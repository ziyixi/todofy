package status

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"io"
	"os"
	"regexp"
	"slices"

	"github.com/ziyixi/todofy/platform/go/kube"
	"github.com/ziyixi/todofy/platform/go/systemd"
	"github.com/ziyixi/todofy/proto/go/wirejson"
	runtime "github.com/ziyixi/todofy/proto/platform/runtime/v1"
)

// workload is one application the daemon reports, and where to look for it.
type workload struct {
	Key              string `json:"workload_key"`
	Deployment       string `json:"deployment"`
	Container        string `json:"container"`
	ReleaseConfigMap string `json:"release_configmap"`
	// Adapter is who says how the application itself is doing (business.go).
	Adapter string `json:"adapter"`
}

// config is platform/k3s/platform/runtime.json: public names only.
type config struct {
	Version         int             `json:"version"`
	Repository      string          `json:"repository"`
	NodeKey         string          `json:"node_key"`
	Namespace       string          `json:"namespace"`
	ExpectedDaemons json.RawMessage `json:"expected_daemons"`
	Workloads       []workload      `json:"workloads"`
}

const (
	maxConfig    = 16 << 10
	maxWorkloads = 16
)

var (
	errConfig         = errors.New("invalid_configuration")
	repositoryPattern = regexp.MustCompile(`\A[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\z`)
	adapters          = []string{byNewsletter, byItself, byService, byDeployment}
)

// matches reports whether a value has a form the proto names.
func matches(format, value string) bool {
	ok, err := wirejson.FormatMatches(runtime.File_platform_runtime_v1_runtime_proto, format, value)
	return err == nil && ok
}

func readConfig(path string) (*config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if len(raw) > maxConfig {
		return nil, errConfig
	}
	read := new(config)
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(read) != nil || decoder.Decode(new(any)) != io.EOF || !read.valid() {
		return nil, errConfig
	}
	slices.SortFunc(read.Workloads, func(a, b workload) int { return cmp.Compare(a.Key, b.Key) })
	return read, nil
}

func (c *config) valid() bool {
	_, daemons := systemd.Expected(string(c.ExpectedDaemons))
	keys := map[string]bool{}
	for _, item := range c.Workloads {
		if !item.valid() || keys[item.Key] {
			return false
		}
		keys[item.Key] = true
	}
	return c.Version == 1 && daemons == nil && matches("WorkloadKey", c.NodeKey) && kube.ValidNamespace(c.Namespace) &&
		repositoryPattern.MatchString(c.Repository) && len(keys) > 0 && len(keys) <= maxWorkloads
}

func (w workload) valid() bool {
	// Kubernetes names have the form of a namespace.
	return matches("WorkloadKey", w.Key) && kube.ValidNamespace(w.Deployment) && kube.ValidNamespace(w.Container) &&
		kube.ValidNamespace(w.ReleaseConfigMap) && slices.Contains(adapters, w.Adapter)
}
