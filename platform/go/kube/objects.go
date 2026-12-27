package kube

// WorkloadLabel opts an object into monitoring; its value is the public alias it is reported under.
const WorkloadLabel = "fleet.ziyixi.science/workload"

// The types below hold only the fields the platform reads. A pointer is a field whose absence says something.

// Meta is an object's metadata.
type Meta struct {
	Name              string            `json:"name"`
	Namespace         string            `json:"namespace"`
	ResourceVersion   string            `json:"resourceVersion"`
	Labels            map[string]string `json:"labels"`
	Generation        *int64            `json:"generation"`
	DeletionTimestamp *string           `json:"deletionTimestamp"`
}

// List is one page of objects. Items is nil when the answer had none, which is not an empty list.
type List[T any] struct {
	Metadata struct {
		Continue string `json:"continue"`
	} `json:"metadata"`
	Items []T `json:"items"`
}

// Condition is one of an object's status conditions.
type Condition struct {
	Type   string `json:"type"`
	Status string `json:"status"`
}

// Container is one container of a Pod template or Pod.
type Container struct {
	Name           string    `json:"name"`
	Image          string    `json:"image"`
	ReadinessProbe *struct{} `json:"readinessProbe"`
}

// PodSpec is a Pod's specification.
type PodSpec struct {
	Containers []Container `json:"containers"`
}

// Deployment is an apps/v1 Deployment.
type Deployment struct {
	Metadata Meta `json:"metadata"`
	Spec     struct {
		Replicas *int64 `json:"replicas"`
		Template struct {
			Spec PodSpec `json:"spec"`
		} `json:"template"`
	} `json:"spec"`
	Status struct {
		Replicas           *int64      `json:"replicas"`
		ReadyReplicas      *int64      `json:"readyReplicas"`
		UpdatedReplicas    *int64      `json:"updatedReplicas"`
		AvailableReplicas  *int64      `json:"availableReplicas"`
		ObservedGeneration *int64      `json:"observedGeneration"`
		Conditions         []Condition `json:"conditions"`
	} `json:"status"`
}

// ContainerStatus is what the kubelet says about one container.
type ContainerStatus struct {
	Name         string `json:"name"`
	ImageID      string `json:"imageID"`
	Ready        bool   `json:"ready"`
	RestartCount int64  `json:"restartCount"`
	State        struct {
		Running *struct{} `json:"running"`
		Waiting *struct {
			Reason string `json:"reason"`
		} `json:"waiting"`
		Terminated *struct {
			ExitCode   int64  `json:"exitCode"`
			Reason     string `json:"reason"`
			FinishedAt string `json:"finishedAt"`
			Message    string `json:"message"`
		} `json:"terminated"`
	} `json:"state"`
}

// WaitingForImage reports a registry or image pull failure that the kubelet will retry.
func (container ContainerStatus) WaitingForImage() bool {
	waiting := container.State.Waiting
	return waiting != nil && (waiting.Reason == "ErrImagePull" || waiting.Reason == "ImagePullBackOff")
}

// Pod is a core/v1 Pod.
type Pod struct {
	Metadata Meta    `json:"metadata"`
	Spec     PodSpec `json:"spec"`
	Status   struct {
		Phase                 string            `json:"phase"`
		Reason                string            `json:"reason"`
		StartTime             string            `json:"startTime"`
		Conditions            []Condition       `json:"conditions"`
		ContainerStatuses     []ContainerStatus `json:"containerStatuses"`
		InitContainerStatuses []ContainerStatus `json:"initContainerStatuses"`
	} `json:"status"`
}

// CronJob is a batch/v1 CronJob.
type CronJob struct {
	Metadata Meta `json:"metadata"`
	Spec     struct {
		Suspend bool `json:"suspend"`
	} `json:"spec"`
	Status struct {
		Active             []struct{} `json:"active"`
		LastScheduleTime   string     `json:"lastScheduleTime"`
		LastSuccessfulTime string     `json:"lastSuccessfulTime"`
	} `json:"status"`
}

// Node is a core/v1 Node.
type Node struct {
	Status struct {
		Conditions []Condition `json:"conditions"`
		NodeInfo   struct {
			KubeletVersion string `json:"kubeletVersion"`
		} `json:"nodeInfo"`
	} `json:"status"`
}

// ConfigMap is a core/v1 ConfigMap.
type ConfigMap struct {
	Metadata Meta              `json:"metadata"`
	Data     map[string]string `json:"data"`
}

// PodMetrics is a metrics.k8s.io/v1beta1 PodMetrics.
type PodMetrics struct {
	Metadata   Meta `json:"metadata"`
	Containers []struct {
		Usage struct {
			CPU    string `json:"cpu"`
			Memory string `json:"memory"`
		} `json:"usage"`
	} `json:"containers"`
}

// FluxCondition keeps the controller message local to the observer. Only the classified state is reported.
type FluxCondition struct {
	Condition
	ObservedGeneration *int64 `json:"observedGeneration"`
	Message            string `json:"message"`
}

// Kustomization is a kustomize.toolkit.fluxcd.io/v1 Kustomization: what Flux applies from one source.
type Kustomization struct {
	Metadata Meta `json:"metadata"`
	Spec     struct {
		Suspend   bool      `json:"suspend"`
		SourceRef SourceRef `json:"sourceRef"`
	} `json:"spec"`
	Status struct {
		ObservedGeneration    *int64          `json:"observedGeneration"`
		Conditions            []FluxCondition `json:"conditions"`
		LastAppliedRevision   string          `json:"lastAppliedRevision"`
		LastAttemptedRevision string          `json:"lastAttemptedRevision"`
		// History has one entry per version and outcome, the newest first.
		History []struct {
			LastReconciledStatus string `json:"lastReconciledStatus"`
			FirstReconciled      string `json:"firstReconciled"`
		} `json:"history"`
	} `json:"status"`
}

// SourceRef names the source of a Kustomization.
type SourceRef struct {
	Namespace string `json:"namespace"`
	Kind      string `json:"kind"`
	Name      string `json:"name"`
}

// Source is a source.toolkit.fluxcd.io/v1 object: where Flux takes a version from, and whether it could.
type Source struct {
	Metadata Meta `json:"metadata"`
	Spec     struct {
		Suspend bool `json:"suspend"`
		Ref     struct {
			Tag string `json:"tag"`
		} `json:"ref"`
	} `json:"spec"`
	Status struct {
		ObservedGeneration *int64 `json:"observedGeneration"`
		Artifact           struct {
			Revision string `json:"revision"`
		} `json:"artifact"`
		Conditions []FluxCondition `json:"conditions"`
	} `json:"status"`
}
