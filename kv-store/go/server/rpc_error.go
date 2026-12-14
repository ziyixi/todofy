// Package server implements the dual-ingress HTTP server for kvstore.v1 and content-addressed CAS blobs.
package server

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/ziyixi/todofy/kv-store/go/engine"
)

const defaultErrorDomain = "common.ziyixi.science"

var rpcHTTPStatus = map[string]int{
	"OK":                  http.StatusOK,
	"CANCELLED":           499,
	"UNKNOWN":             http.StatusInternalServerError,
	"INVALID_ARGUMENT":    http.StatusBadRequest,
	"DEADLINE_EXCEEDED":   http.StatusGatewayTimeout,
	"NOT_FOUND":           http.StatusNotFound,
	"ALREADY_EXISTS":      http.StatusConflict,
	"PERMISSION_DENIED":   http.StatusForbidden,
	"RESOURCE_EXHAUSTED":  http.StatusTooManyRequests,
	"FAILED_PRECONDITION": http.StatusBadRequest,
	"ABORTED":             http.StatusConflict,
	"OUT_OF_RANGE":        http.StatusBadRequest,
	"UNIMPLEMENTED":       http.StatusNotImplemented,
	"INTERNAL":            http.StatusInternalServerError,
	"UNAVAILABLE":         http.StatusServiceUnavailable,
	"DATA_LOSS":           http.StatusInternalServerError,
	"UNAUTHENTICATED":     http.StatusUnauthorized,
}

func httpStatusForCode(code string) int {
	if st, ok := rpcHTTPStatus[code]; ok {
		return st
	}
	return http.StatusInternalServerError
}

type errorInfoDetail struct {
	Type   string `json:"@type"`
	Reason string `json:"reason"`
	Domain string `json:"domain"`
}

type rpcErrorBody struct {
	Error struct {
		Code    int               `json:"code"`
		Message string            `json:"message"`
		Status  string            `json:"status"`
		Details []errorInfoDetail `json:"details"`
	} `json:"error"`
}

func setPrivateHeaders(h http.Header) {
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
}

func writeRPCError(w http.ResponseWriter, kvErr *engine.KvError) {
	status := httpStatusForCode(kvErr.Code)
	var body rpcErrorBody
	body.Error.Code = status
	body.Error.Message = kvErr.Message
	body.Error.Status = kvErr.Code
	body.Error.Details = []errorInfoDetail{
		{
			Type:   "type.googleapis.com/google.rpc.ErrorInfo",
			Reason: kvErr.Reason,
			Domain: defaultErrorDomain,
		},
	}
	raw, _ := json.Marshal(body)
	setPrivateHeaders(w.Header())
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

func writeError(w http.ResponseWriter, err error) {
	var kvErr *engine.KvError
	if errors.As(err, &kvErr) {
		writeRPCError(w, kvErr)
		return
	}
	writeRPCError(w, engine.NewKvError("INTERNAL", "KV_INTERNAL_ERROR", "Internal KV store error"))
}
