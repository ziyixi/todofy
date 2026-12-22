// Command kv-store runs the VPS shared KV, content-addressed blob, and FTS5 storage service and its sync jobs.
package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/ziyixi/todofy/kv-store/go/auth"
	"github.com/ziyixi/todofy/kv-store/go/declared"
	"github.com/ziyixi/todofy/kv-store/go/engine"
	"github.com/ziyixi/todofy/kv-store/go/server"
	kvsync "github.com/ziyixi/todofy/kv-store/go/sync"
	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	goservice "github.com/ziyixi/todofy/packages/go-service"
	tracing "github.com/ziyixi/todofy/packages/go-tracing"
)

func resolveDataDir(arg string) string {
	if arg != "" {
		return arg
	}
	if env := os.Getenv("KV_DATA_DIR"); env != "" {
		return env
	}
	return "/data/kv-store"
}

func envInt(name string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return fallback
	}
	val, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	return val
}

// storageKey is the Storage application key of the kv-copies namespace, "" when neither it nor its source is set.
func storageKey() (string, error) {
	reportKey := strings.TrimSpace(os.Getenv("FLEET_REPORT_HMAC_KEY"))
	key := strings.TrimSpace(os.Getenv("KV_BACKUP_KEY"))
	if key != "" || reportKey == "" {
		return key, nil
	}
	return kvsync.KvStorageKey(reportKey)
}

// storageClient is for the sync jobs, which retry for minutes; a request reads blobs through blobSource instead.
func storageClient() (*gojobkit.StorageObjects, error) {
	key, err := storageKey()
	if err != nil {
		return nil, err
	}
	origin := strings.TrimRight(strings.TrimSpace(os.Getenv(declared.Storage.OriginVariable)), "/")
	return gojobkit.NewStorageObjects(origin, key, gojobkit.StorageOptions{})
}

// blobSource reads evicted blobs while a caller waits; nil without Storage's origin or key.
func blobSource() (server.FetchBlob, error) {
	key, err := storageKey()
	if err != nil || key == "" {
		return nil, err
	}
	storage, err := declared.Storage.Open(key, tracing.Transport)
	if err != nil || storage == nil {
		return nil, err
	}
	return server.RemoteBlobs(storage), nil
}

// record sends the command's spans to the trace store until the returned function is called.
func record() (stop func()) {
	return tracing.Start("kv-store", declared.Traces, tracing.Token(strings.TrimSpace(os.Getenv("FLEET_REPORT_HMAC_KEY"))))
}

func loadPolicy() (*auth.TokenPolicy, error) {
	if policyFile := strings.TrimSpace(os.Getenv("KV_TOKEN_POLICY_FILE")); policyFile != "" {
		return auth.PolicyFromFile(policyFile)
	}
	if inline := strings.TrimSpace(os.Getenv("KV_TOKEN_POLICY_JSON")); inline != "" {
		return auth.PolicyFromJSON([]byte(inline))
	}
	derivedNamespaces := strings.TrimSpace(os.Getenv("KV_DERIVED_NAMESPACES"))
	reportKey := strings.TrimSpace(os.Getenv("FLEET_REPORT_HMAC_KEY"))
	if derivedNamespaces != "" && reportKey != "" {
		prevKey := strings.TrimSpace(os.Getenv("FLEET_REPORT_HMAC_KEY_PREVIOUS"))
		return auth.PolicyFromDerivedNamespaces(reportKey, strings.Split(derivedNamespaces, ","), prevKey, nil)
	}
	return nil, errors.New("KV_TOKEN_POLICY_FILE, KV_TOKEN_POLICY_JSON, or (KV_DERIVED_NAMESPACES + FLEET_REPORT_HMAC_KEY) is required")
}

func runIdentity() error {
	path := auth.ResolveBuildInfoPath()
	raw, err := os.ReadFile(path)
	if err == nil {
		_, err = os.Stdout.Write(raw)
		return err
	}
	_, err = os.Stdout.WriteString(`{"source_sha":null}` + "\n")
	return err
}

func runServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	dataDirFlag := fs.String("data-dir", "", "KV data directory")
	publicPort := fs.Int("public-port", envInt("KV_PUBLIC_PORT", 8080), "public listener port")
	internalPort := fs.Int("internal-port", envInt("KV_INTERNAL_PORT", 8081), "internal listener port")
	if err := fs.Parse(args); err != nil {
		return err
	}
	policy, err := loadPolicy()
	if err != nil {
		return err
	}
	maxBlobMB := int64(envInt("KV_MAX_LOCAL_BLOB_MB", engine.DefaultMaxLocalBlobBytes/(1024*1024)))
	eng, err := engine.Open(resolveDataDir(*dataDirFlag), engine.Options{
		MaxLocalBlobBytes: maxBlobMB * 1024 * 1024,
		NamespaceQuotas:   policy.Quotas,
	})
	if err != nil {
		return err
	}
	defer func() { _ = eng.Close() }()

	fetchBlob, err := blobSource()
	if err != nil {
		return err
	}
	defer record()()
	return goservice.Serve(
		goservice.Listener{
			Port:    *publicPort,
			Handler: tracing.Handler(server.NewHandler(eng, policy, server.Options{RequireAccess: true, FetchBlob: fetchBlob})),
		},
		goservice.Listener{
			Port:    *internalPort,
			Handler: tracing.Handler(server.NewHandler(eng, policy, server.Options{FetchBlob: fetchBlob})),
		},
	)
}

// openForSync opens the store and Storage for a command that copies the one to the other.
func openForSync(cmd, dataDir string) (*engine.Engine, *gojobkit.StorageObjects, error) {
	// Opening would create an empty kv.db, which an unfinished restore would then take for a restored one.
	if _, err := os.Stat(filepath.Join(dataDir, "kv.db")); err != nil {
		return nil, nil, fmt.Errorf("%s needs a restored or served kv.db: %w", cmd, err)
	}
	storage, err := storageClient()
	if err != nil {
		return nil, nil, err
	}
	maxBlobMB := int64(envInt("KV_MAX_LOCAL_BLOB_MB", engine.DefaultMaxLocalBlobBytes/(1024*1024)))
	eng, err := engine.Open(dataDir, engine.Options{
		MaxLocalBlobBytes: maxBlobMB * 1024 * 1024,
	})
	return eng, storage, err
}

func runRestore(args []string) error {
	fs := flag.NewFlagSet("restore", flag.ContinueOnError)
	dataDirFlag := fs.String("data-dir", "", "KV data directory")
	force := fs.Bool("force", false, "overwrite existing kv.db")
	if err := fs.Parse(args); err != nil {
		return err
	}
	storage, err := storageClient()
	if err != nil {
		return err
	}
	result, err := kvsync.RestoreFromStorage(resolveDataDir(*dataDirFlag), storage, *force)
	if err != nil {
		return err
	}
	return writeResultJSON(result)
}

func writeResultJSON(result map[string]any) error {
	raw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	_, err = os.Stdout.Write(append(raw, '\n'))
	return err
}

// run returns the process's exit code: a job says with it whether it is on time, any other command only that it failed.
func run(argv []string) (int, error) {
	if len(argv) == 0 {
		return 1, errors.New("usage: kv-store <serve|job|restore|identity|probe>")
	}
	switch argv[0] {
	case "identity":
		return 0, runIdentity()
	case "serve":
		return 0, runServe(argv[1:])
	case "job":
		return runJob(argv[1:])
	case "restore":
		return 0, runRestore(argv[1:])
	case "probe":
		return 0, runProbe()
	default:
		return 1, fmt.Errorf("unknown command: %s", argv[0])
	}
}

func main() {
	code, err := run(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		code = 1
	}
	os.Exit(code)
}
