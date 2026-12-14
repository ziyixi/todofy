// Command goclean checks Go formatting (rule GO-STYLE) and file/function size and complexity (rule SIZE).
//
// Standard library only so it builds with zero external dependencies and runs identically over the public
// repository and @private.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const (
	maxFileLines  = 1000
	maxFuncLines  = 120
	maxComplexity = 20
	maxParams     = 5
)

// Finding describes one rule violation in a Go source file.
type Finding struct {
	Path   string
	Line   int
	Rule   string
	Detail string
}

func (f Finding) String() string {
	if f.Line > 0 {
		return fmt.Sprintf("%s:%d: %s (%s)", f.Path, f.Line, f.Detail, f.Rule)
	}
	return fmt.Sprintf("%s: %s (%s)", f.Path, f.Detail, f.Rule)
}

// CheckFormat verifies that src matches gofmt output byte-for-byte.
func CheckFormat(path string, src []byte) ([]byte, *Finding, error) {
	formatted, err := format.Source(src)
	if err != nil {
		return nil, &Finding{Path: path, Rule: "rule GO-STYLE", Detail: "syntax error: " + err.Error()}, nil
	}
	if !bytes.Equal(src, formatted) {
		return formatted, &Finding{Path: path, Rule: "rule GO-STYLE", Detail: "not gofmt-formatted"}, nil
	}
	return formatted, nil, nil
}

type sizeContext struct {
	path      string
	fset      *token.FileSet
	codeLines map[int]bool
	isTest    bool
}

// CheckSize checks rule SIZE limits on one Go file: non-blank/non-comment file lines, function length
// (exempting *_test.go), cyclomatic complexity and positional parameter count.
func CheckSize(path string, src []byte) []Finding {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, path, src, parser.ParseComments)
	if err != nil {
		return []Finding{{Path: path, Rule: "rule SIZE", Detail: "parse error: " + err.Error()}}
	}
	ctx := sizeContext{
		path:      path,
		fset:      fset,
		codeLines: activeCodeLines(fset, file, src),
		isTest:    strings.HasSuffix(path, "_test.go"),
	}
	var findings []Finding
	if len(ctx.codeLines) > maxFileLines {
		findings = append(findings, Finding{
			Path:   path,
			Line:   1,
			Rule:   "rule SIZE",
			Detail: fmt.Sprintf("file has %d code lines (max %d)", len(ctx.codeLines), maxFileLines),
		})
	}
	ast.Inspect(file, func(n ast.Node) bool {
		switch fn := n.(type) {
		case *ast.FuncDecl:
			findings = append(findings, checkFunc(ctx, fn.Name.Name, fn.Type, fn.Body)...)
		case *ast.FuncLit:
			findings = append(findings, checkFunc(ctx, "func literal", fn.Type, fn.Body)...)
		}
		return true
	})
	return findings
}

func checkFunc(ctx sizeContext, name string, fnType *ast.FuncType, body *ast.BlockStmt) []Finding {
	var findings []Finding
	startLine := ctx.fset.Position(fnType.Pos()).Line
	if params := paramCount(fnType); params > maxParams {
		findings = append(findings, Finding{
			Path:   ctx.path,
			Line:   startLine,
			Rule:   "rule SIZE",
			Detail: fmt.Sprintf("%s has %d parameters (max %d)", name, params, maxParams),
		})
	}
	if body == nil {
		return findings
	}
	if !ctx.isTest {
		lines := countSpanLines(ctx.codeLines, ctx.fset.Position(fnType.Pos()).Line, ctx.fset.Position(body.End()).Line)
		if lines > maxFuncLines {
			findings = append(findings, Finding{
				Path:   ctx.path,
				Line:   startLine,
				Rule:   "rule SIZE",
				Detail: fmt.Sprintf("%s has %d code lines (max %d)", name, lines, maxFuncLines),
			})
		}
	}
	if complexity := cyclomatic(body); complexity > maxComplexity {
		findings = append(findings, Finding{
			Path:   ctx.path,
			Line:   startLine,
			Rule:   "rule SIZE",
			Detail: fmt.Sprintf("%s has cyclomatic complexity %d (max %d)", name, complexity, maxComplexity),
		})
	}
	return findings
}

func paramCount(fnType *ast.FuncType) int {
	if fnType.Params == nil {
		return 0
	}
	total := 0
	for _, field := range fnType.Params.List {
		if len(field.Names) == 0 {
			total++
		} else {
			total += len(field.Names)
		}
	}
	return total
}

func cyclomatic(body *ast.BlockStmt) int {
	score := 1
	ast.Inspect(body, func(n ast.Node) bool {
		if n == nil {
			return false
		}
		// Nested function literals are checked separately as their own functions.
		if _, ok := n.(*ast.FuncLit); ok {
			return false
		}
		switch node := n.(type) {
		case *ast.IfStmt, *ast.ForStmt, *ast.RangeStmt:
			score++
		case *ast.CaseClause:
			if len(node.List) > 0 {
				score++
			}
		case *ast.CommClause:
			if node.Comm != nil {
				score++
			}
		case *ast.BinaryExpr:
			if node.Op == token.LAND || node.Op == token.LOR {
				score++
			}
		}
		return true
	})
	return score
}

func activeCodeLines(fset *token.FileSet, file *ast.File, src []byte) map[int]bool {
	masked := make([]byte, len(src))
	copy(masked, src)
	base := fset.File(file.Pos())
	for _, group := range file.Comments {
		for _, comment := range group.List {
			start := base.Offset(comment.Pos())
			end := base.Offset(comment.End())
			for i := start; i < end && i < len(masked); i++ {
				if masked[i] != '\n' {
					masked[i] = ' '
				}
			}
		}
	}
	lines := make(map[int]bool)
	lineNo := 1
	for _, raw := range bytes.Split(masked, []byte("\n")) {
		if len(bytes.TrimSpace(raw)) > 0 {
			lines[lineNo] = true
		}
		lineNo++
	}
	return lines
}

func countSpanLines(codeLines map[int]bool, start, end int) int {
	count := 0
	for line := start; line <= end; line++ {
		if codeLines[line] {
			count++
		}
	}
	return count
}

func loadTargets(manifestPath string, args []string) ([]string, error) {
	var paths []string
	if manifestPath != "" {
		raw, err := os.ReadFile(manifestPath)
		if err != nil {
			return nil, err
		}
		if err := json.Unmarshal(raw, &paths); err != nil {
			return nil, err
		}
	}
	paths = append(paths, args...)
	seen := make(map[string]bool)
	var out []string
	for _, p := range paths {
		if !strings.HasSuffix(p, ".go") || seen[p] {
			continue
		}
		seen[p] = true
		out = append(out, p)
	}
	sort.Strings(out)
	return out, nil
}

func run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("goclean", flag.ContinueOnError)
	fs.SetOutput(stderr)
	mode := fs.String("mode", "all", "check mode: format, size, or all")
	root := fs.String("root", ".", "base directory for relative file paths")
	manifest := fs.String("manifest", "", "optional JSON array of paths relative to root")
	write := fs.Bool("write", false, "rewrite unformatted files (format mode only)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *mode != "format" && *mode != "size" && *mode != "all" {
		fmt.Fprintf(stderr, "unknown mode %q\n", *mode)
		return 2
	}
	targets, err := loadTargets(*manifest, fs.Args())
	if err != nil {
		fmt.Fprintf(stderr, "load targets: %v\n", err)
		return 2
	}
	findings, err := processTargets(*root, *mode, *write, targets)
	if err != nil {
		fmt.Fprintf(stderr, "goclean: %v\n", err)
		return 2
	}
	for _, finding := range findings {
		fmt.Fprintln(stdout, finding.String())
	}
	if len(findings) > 0 {
		return 1
	}
	return 0
}

func processTargets(root, mode string, write bool, targets []string) ([]Finding, error) {
	var findings []Finding
	for _, rel := range targets {
		full := rel
		if !filepath.IsAbs(rel) {
			full = filepath.Join(root, rel)
		}
		src, err := os.ReadFile(full)
		if err != nil {
			return nil, err
		}
		if mode == "format" || mode == "all" {
			formatted, finding, err := CheckFormat(rel, src)
			if err != nil {
				return nil, err
			}
			if finding != nil {
				if write && formatted != nil {
					if err := os.WriteFile(full, formatted, 0o644); err != nil {
						return nil, err
					}
					src = formatted
				} else {
					findings = append(findings, *finding)
				}
			}
		}
		if mode == "size" || mode == "all" {
			findings = append(findings, CheckSize(rel, src)...)
		}
	}
	return findings, nil
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}
