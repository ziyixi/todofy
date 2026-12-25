// Command go-gen writes the Go half of a proto service: the interface its handlers implement, their routes on a
// goservice.Mux, and a client over a goservice.Dependency. defs.bzl's go_service_library runs it on the descriptors
// Bazel already built, so there is no protoc plugin to install and nothing generated is committed.
//
//	go-gen -proto platform/runtime/v1/runtime.proto -messages <import path> -importpath <import path> -out x.go set.bin...
//
// A package of several files is `-proto` once for each; one of them holds the service.
package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"path"
	"slices"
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
	var sources []string
	flag.Func("proto", "a proto file of the package, as its descriptor names it", func(name string) error {
		sources = append(sources, name)
		return nil
	})
	messages := flag.String("messages", "", "the import path of its generated messages")
	importPath := flag.String("importpath", "", "the import path of the generated package")
	out := flag.String("out", "", "the Go file to write")
	flag.Parse()
	code, err := generate(sources, *messages, *importPath, flag.Args())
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

func generate(sources []string, messages, importPath string, sets []string) ([]byte, error) {
	files, err := readFiles(sets)
	if err != nil {
		return nil, err
	}
	// The repository's protos name no Go package, so every file gets one of its own here; only the service's is ever used.
	params := make([]string, 0, len(files))
	for _, file := range files {
		target := "example.com/unused/" + strings.TrimSuffix(file.GetName(), ".proto")
		if slices.Contains(sources, file.GetName()) {
			target = messages
		}
		params = append(params, "M"+file.GetName()+"="+target)
	}
	parameter := strings.Join(params, ",")
	plugin, err := protogen.Options{}.New(&pluginpb.CodeGeneratorRequest{
		FileToGenerate: sources,
		Parameter:      &parameter,
		ProtoFile:      files,
	})
	if err != nil {
		return nil, err
	}
	var file *protogen.File
	for _, name := range sources {
		if found := plugin.FilesByPath[name]; len(found.Services) > 0 {
			if file != nil {
				return nil, errors.New(name + " is a second file with a service")
			}
			file = found
		}
	}
	if file == nil {
		return nil, fmt.Errorf("no service in %v", sources)
	}
	source := file.Desc.Path()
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
	get, repeatable             bool
}

func readMethod(out *protogen.GeneratedFile, method *protogen.Method) (rpc, error) {
	rule, _ := proto.GetExtension(method.Desc.Options(), annotations.E_Http).(*annotations.HttpRule)
	options, _ := method.Desc.Options().(*descriptorpb.MethodOptions)
	read := rpc{
		name:       method.GoName,
		path:       rule.GetPost(),
		request:    "*" + out.QualifiedGoIdent(method.Input.GoIdent),
		answer:     "*" + out.QualifiedGoIdent(method.Output.GoIdent),
		repeatable: options.GetIdempotencyLevel() != descriptorpb.MethodOptions_IDEMPOTENCY_UNKNOWN,
	}
	// A machine call carries one message each way, or reads something by its name (goservice.Get); the other bindings are
	// for browsers, which our Workers serve.
	if read.path != "" && rule.GetBody() == "*" && !strings.Contains(read.path, "{") {
		return read, nil
	}
	read.path, read.get = rule.GetGet(), true
	if read.path == "" || strings.Count(read.path, "{") > 1 {
		return rpc{}, fmt.Errorf("%s: a Go service takes GET bindings with at most one path variable, and POST bindings"+
			" with body \"*\" and none", method.Desc.FullName())
	}
	return read, nil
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
		register, pattern := "Unary", "POST "+m.path
		if m.get {
			register, pattern = "Get", m.path
		}
		out.P(runtime(register), `(mux, "`, pattern, `", func() `, m.request, " { return new(", message, ") }, server.", m.name, ")")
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
		call := fmt.Sprintf("Call(ctx, %q, %t, request, answer)", m.path, m.repeatable)
		if m.get {
			call = fmt.Sprintf("Get(ctx, %q, request, answer)", m.path)
		}
		out.P("if err := c.Dependency.", call, "; err != nil {")
		out.P("return nil, err")
		out.P("}")
		out.P("return answer, nil")
		out.P("}")
	}
	return nil
}
