package status

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/ziyixi/todofy/platform/go/fakes"
)

const (
	deliveryPath = "/api/v1/deliveries/stage-a"
	stagePath    = "kubernetes /apis/kustomize.toolkit.fluxcd.io/v1/namespaces/flux-system/kustomizations/stage-a"
	sourcePath   = "kubernetes /apis/source.toolkit.fluxcd.io/v1/namespaces/flux-system/ocirepositories/source-a"
)

func receiptPair() (fakes.Object, fakes.Object) {
	metadata := func(name string) fakes.Object {
		return fakes.Object{"name": name, "namespace": "flux-system", "generation": 2}
	}
	good := fakes.Object{"type": "Ready", "status": "True", "observedGeneration": 2}
	signed := fakes.Object{"type": "SourceVerified", "status": "True", "observedGeneration": 2}
	revision := "delivery-example@" + imageHash
	stage := fakes.Object{"metadata": metadata("stage-a"),
		"spec":   fakes.Object{"sourceRef": fakes.Object{"name": "source-a", "kind": "OCIRepository"}},
		"status": fakes.Object{"observedGeneration": 2, "lastAppliedRevision": revision, "lastAttemptedRevision": revision, "conditions": []any{good}}}
	source := fakes.Object{"metadata": metadata("source-a"), "spec": fakes.Object{"ref": fakes.Object{"tag": "delivery-example"}},
		"status": fakes.Object{"observedGeneration": 2, "conditions": []any{good, signed}, "artifact": fakes.Object{"revision": revision, "digest": "sha256:" + strings.Repeat("c", 64)}}}
	return stage, source
}

func TestDeliveryIsNamedAndVerified(t *testing.T) {
	n := healthy(t)
	stage, source := receiptPair()
	n.Set(stagePath, stage)
	n.Set(sourcePath, source)
	code, answer := n.get(t, deliveryPath)
	if code != 200 || answer["manifest_digest"] != imageHash || answer["state"] != "ready" || answer["name"] != "deliveries/stage-a" || !slices.Equal(n.Asked(), []string{strings.Replace(stagePath, " ", " GET ", 1), strings.Replace(sourcePath, " ", " GET ", 1)}) {
		t.Fatalf("receipt %v %v reads %v", code, answer, n.Asked())
	}
	for _, tc := range []struct {
		object, path, field string
		value               any
	}{
		{"stage", stagePath, "status.lastAppliedRevision", "wrong"},
		{"stage", stagePath, "status.observedGeneration", 1},
		{"stage", stagePath, "status.conditions.0.observedGeneration", 1},
		{"stage", stagePath, "spec.suspend", true},
		{"source", sourcePath, "status.conditions.1.status", "False"},
		{"source", sourcePath, "status.observedGeneration", 1},
		{"source", sourcePath, "status.artifact.revision", "wrong@" + imageHash},
		{"source", sourcePath, "status.artifact.revision", "delivery-example@wrong"},
	} {
		original := n.Answer(tc.path).(fakes.Object)
		n.Set(tc.path, fakes.With(original, tc.field, tc.value))
		code, got := n.get(t, deliveryPath)
		if code != 200 || got["state"] != "pending" || got["manifest_digest"] != nil {
			t.Errorf("%s %s accepted: %v", tc.object, tc.field, got)
		}
		n.Set(tc.path, original)
	}
	blocked := fakes.With(stage, "status.conditions", []any{fakes.Object{"type": "Ready", "status": "False", "message": "sensitive UNIT_RELEASE_LOCKED"}})
	n.Set(stagePath, blocked)
	_, answer = n.get(t, deliveryPath)
	raw, _ := json.Marshal(answer)
	if answer["state"] != "locked" || answer["manifest_digest"] != imageHash || strings.Contains(string(raw), "sensitive") {
		t.Fatalf("unsafe hold %v", answer)
	}
	n.Set(stagePath, fakes.With(blocked, "status.lastAttemptedRevision", "earlier"))
	if _, got := n.get(t, deliveryPath); got["state"] != "pending" {
		t.Fatal("accepted an obsolete refusal")
	}
}

func TestDeliveryRejectsBadSelectors(t *testing.T) {
	n := healthy(t)
	for _, path := range []string{"/api/v1/deliveries/UPPER", deliveryPath + "?namespace=other", "/api/v1/deliveries/stage%2Fother"} {
		if status, _ := n.get(t, path); status < 400 {
			t.Fatalf("unexpected status %d", status)
		}
	}
	if len(n.Asked()) != 0 {
		t.Fatal("invalid selectors reached the cluster")
	}
	stage, _ := receiptPair()
	n.Set(stagePath, fakes.With(stage, "spec.sourceRef.namespace", "foreign"))
	if status, _ := n.get(t, deliveryPath); status != 404 || len(n.Asked()) != 1 {
		t.Fatal("cross-namespace source")
	}
	n.Set(stagePath, stage)
	n.Set(sourcePath, 403)
	if status, _ := n.get(t, deliveryPath); status != 503 {
		t.Fatal("unreadable source")
	}
}
