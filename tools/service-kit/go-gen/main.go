// Command go-gen writes the Go half of a proto service: the interface its handlers implement, their routes on a
// goservice.Mux, and a client over a goservice.Dependency. defs.bzl's go_service_library runs it on the descriptors
// Bazel already built, so there is no protoc plugin to install and nothing generated is committed.
//
//	go-gen -proto kvstore/v1/kvstore.proto -messages <import path> -importpath <import path> -out x.go set.bin...
package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"path"
	"strings"

	"google.golang.org/genproto/googleapis/api/annotations"
	"google.golang.org/protobuf/compiler/protogen"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/pluginpb"
)

const (
	contextPackage = protogen.GoImportPath("context")
	runtimePackage = protogen.GoImportPath("github.com/ziyixi/todofy/packages/go-service")
)

func main() {
	source := flag.String("proto", "", "the proto file, as its descriptor names it")
	messages := flag.String("messages", "", "the import path of its generated messages")
	importPath := flag.String("importpath", "", "the import path of the generated package")
	out := flag.String("out", "", "the Go file to write")
	flag.Parse()
	code, err := generate(*source, *messages, *importPath, flag.Args())
	if err == nil {
		err = os.WriteFile(*out, code, 0o644)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "go-gen:", err)
		os.Exit(1)
	}
}

func readFiles(sets []string) ([]*descriptorpb.FileDescriptorProto, error) {
	var files []*descriptorpb.FileDescriptorProto
	seen := map[string]bool{}
	for _, name := range sets {
		raw, err := os.ReadFile(name)
		if err != nil {
			return nil, err
		}
		var set descriptorpb.FileDescriptorSet
		if err := proto.Unmarshal(raw, &set); err != nil {
			return nil, err
		}
		for _, file := range set.GetFile() {
			if !seen[file.GetName()] {
				seen[file.GetName()] = true
				files = append(files, file)
			}
		}
	}
	return files, nil
}

func generate(source, messages, importPath string, sets []string) ([]byte, error) {
	files, err := readFiles(sets)
	if err != nil {
		return nil, err
	}
	// The repository's protos name no Go package, so every file gets one here; only the service's own is ever used.
	params := make([]string, 0, len(files))
	for _, file := range files {
		target := "example.com/unused/" + path.Dir(file.GetName())
		if file.GetName() == source {
			target = messages
		}
		params = append(params, "M"+file.GetName()+"="+target)
	}
	parameter := strings.Join(params, ",")
	plugin, err := protogen.Options{}.New(&pluginpb.CodeGeneratorRequest{
		FileToGenerate: []string{source},
		Parameter:      &parameter,
		ProtoFile:      files,
	})
	if err != nil {
		return nil, err
	}
	file := plugin.FilesByPath[source]
	if len(file.Services) == 0 {
		return nil, errors.New(source + " has no service")
	}
	out := plugin.NewGeneratedFile("service.go", protogen.GoImportPath(importPath))
	out.P("// Code generated from ", source, " by tools/service-kit/go-gen. DO NOT EDIT.")
	out.P()
	out.P("// Package ", path.Base(importPath), " serves and calls the services of ", source, ".")
	out.P("package ", path.Base(importPath))
	for _, service := range file.Services {
		if err := writeService(out, service); err != nil {
			return nil, err
		}
	}
	return out.Content()
}

// rpc is one method as the templates below need it.
type rpc struct {
	name, path, request, answer string
	repeatable                  bool
}

func readMethod(out *protogen.GeneratedFile, method *protogen.Method) (rpc, error) {
	rule, _ := proto.GetExtension(method.Desc.Options(), annotations.E_Http).(*annotations.HttpRule)
	route := rule.GetPost()
	// Machine calls carry one message each way; the other bindings are for browsers, which our Workers serve.
	if route == "" || rule.GetBody() != "*" || strings.Contains(route, "{") {
		return rpc{}, fmt.Errorf("%s: a Go service takes POST bindings with body \"*\" and no path variables", method.Desc.FullName())
	}
	options, _ := method.Desc.Options().(*descriptorpb.MethodOptions)
	return rpc{
		name:       method.GoName,
		path:       route,
		request:    "*" + out.QualifiedGoIdent(method.Input.GoIdent),
		answer:     "*" + out.QualifiedGoIdent(method.Output.GoIdent),
		repeatable: options.GetIdempotencyLevel() != descriptorpb.MethodOptions_IDEMPOTENCY_UNKNOWN,
	}, nil
}

func writeService(out *protogen.GeneratedFile, service *protogen.Service) error {
	name := strings.TrimSuffix(service.GoName, "Service")
	ctx := out.QualifiedGoIdent(contextPackage.Ident("Context"))
	runtime := func(ident string) string { return out.QualifiedGoIdent(runtimePackage.Ident(ident)) }
	methods := make([]rpc, 0, len(service.Methods))
	for _, method := range service.Methods {
		read, err := readMethod(out, method)
		if err != nil {
			return err
		}
		methods = append(methods, read)
	}

	out.P()
	out.P("// ", name, "Server is what an implementation of ", service.Desc.FullName(), " provides.")
	out.P("type ", name, "Server interface {")
	for _, m := range methods {
		out.P(m.name, "(ctx ", ctx, ", request ", m.request, ") (", m.answer, ", error)")
	}
	out.P("}")
	out.P()
	out.P("// Register", name, " serves every rpc of ", service.Desc.FullName(), " on mux.")
	out.P("func Register", name, "(mux *", runtime("Mux"), ", server ", name, "Server) {")
	for _, m := range methods {
		message := strings.TrimPrefix(m.request, "*")
		out.P(runtime("Unary"), `(mux, "POST `, m.path, `", func() `, m.request, " { return new(", message, ") }, server.", m.name, ")")
	}
	out.P("}")
	out.P()
	out.P("// ", name, "Client calls ", service.Desc.FullName(), " within the limits its dependency declares.")
	out.P("type ", name, "Client struct{ Dependency *", runtime("Dependency"), " }")
	for _, m := range methods {
		message := strings.TrimPrefix(m.answer, "*")
		out.P()
		out.P("// ", m.name, " is the rpc of the same name.")
		out.P("func (c ", name, "Client) ", m.name, "(ctx ", ctx, ", request ", m.request, ") (", m.answer, ", error) {")
		out.P("answer := new(", message, ")")
		out.P(`if err := c.Dependency.Call(ctx, "`, m.path, `", `, m.repeatable, ", request, answer); err != nil {")
		out.P("return nil, err")
		out.P("}")
		out.P("return answer, nil")
		out.P("}")
	}
	return nil
}
