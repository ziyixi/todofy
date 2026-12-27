package status

import (
	"context"
	"errors"
	"regexp"
	"strings"

	goservice "github.com/ziyixi/todofy/packages/go-service"
	"github.com/ziyixi/todofy/platform/go/kube"
	runtime "github.com/ziyixi/todofy/proto/platform/runtime/v1"
)

var stageKey = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
var manifestDigest = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

func conditionAt(conditions []kube.FluxCondition, generation *int64, kind string) kube.FluxCondition {
	for _, c := range conditions {
		if c.Type == kind && generation != nil && (c.ObservedGeneration == nil || *c.ObservedGeneration == *generation) {
			return c
		}
	}
	return kube.FluxCondition{}
}

func current(meta kube.Meta, seen *int64) bool {
	return meta.DeletionTimestamp == nil && meta.Generation != nil && seen != nil && *seen == *meta.Generation
}

func verifiedDigest(source *kube.Source) string {
	s := source.Status
	if source.Spec.Suspend || !current(source.Metadata, s.ObservedGeneration) ||
		conditionAt(s.Conditions, source.Metadata.Generation, "Ready").Status != "True" ||
		conditionAt(s.Conditions, source.Metadata.Generation, "SourceVerified").Status != "True" {
		return ""
	}
	tag, digest, ok := strings.Cut(s.Artifact.Revision, "@")
	if !ok || tag == "" || tag != source.Spec.Ref.Tag || !manifestDigest.MatchString(digest) {
		return ""
	}
	return digest
}

func lookupError(err error) error {
	if errors.Is(err, kube.ErrMissing) {
		return goservice.NewError(goservice.NotFound, "NOT_FOUND", "Delivery not found.")
	}
	return goservice.NewError(goservice.Unavailable, "UNAVAILABLE", "Delivery status unavailable.")
}

// GetDelivery reads a stage and its referenced OCI source under the runtime's named grants.
// The registry manifest identity is in artifact.revision. artifact.digest describes local storage.
func (s *Service) GetDelivery(ctx context.Context, request *runtime.GetDeliveryRequest) (*runtime.Delivery, error) {
	key, ok := strings.CutPrefix(request.GetName(), "deliveries/")
	if !ok || !stageKey.MatchString(key) {
		return nil, goservice.NewError(goservice.InvalidArgument, "BAD_REQUEST", "Invalid stage name.")
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	stage, err := s.reader.cluster.Kustomization(ctx, key)
	if err != nil {
		return nil, lookupError(err)
	}
	ref := stage.Spec.SourceRef
	if stage.Metadata.Name != key || stage.Metadata.Namespace != "flux-system" || ref.Kind != "OCIRepository" ||
		(ref.Namespace != "" && ref.Namespace != "flux-system") || !stageKey.MatchString(ref.Name) {
		return nil, lookupError(kube.ErrMissing)
	}
	source, err := s.reader.cluster.OCIRepository(ctx, ref.Name)
	if err != nil {
		return nil, lookupError(err)
	}
	if source.Metadata.Name != ref.Name || source.Metadata.Namespace != "flux-system" {
		return nil, lookupError(kube.ErrMissing)
	}
	return receipt(request.GetName(), stage, source), nil
}

func receipt(name string, stage *kube.Kustomization, source *kube.Source) *runtime.Delivery {
	result := &runtime.Delivery{Name: name, State: "pending"}
	digest := verifiedDigest(source)
	if digest == "" || stage.Spec.Suspend || stage.Metadata.DeletionTimestamp != nil {
		return result
	}
	revision := source.Status.Artifact.Revision
	ready := conditionAt(stage.Status.Conditions, stage.Metadata.Generation, "Ready")
	switch {
	case ready.Status == "True" && current(stage.Metadata, stage.Status.ObservedGeneration) && stage.Status.LastAppliedRevision == revision:
		result.State, result.ManifestDigest = "ready", &digest
	case ready.Status != "True" && ready.ReleaseLocked() && stage.Status.LastAttemptedRevision == revision:
		result.State, result.ManifestDigest = "locked", &digest
	}
	return result
}
