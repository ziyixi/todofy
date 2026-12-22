package goservice

import (
	"encoding/json"
	"errors"
	"net/http"
)

// Code is a google.rpc.Code name, as errors carry it in JSON.
type Code string

// The codes a service answers. Only Unavailable (a dependency failed) and ResourceExhausted invite the caller to repeat.
const (
	Aborted            Code = "ABORTED"
	AlreadyExists      Code = "ALREADY_EXISTS"
	FailedPrecondition Code = "FAILED_PRECONDITION"
	Internal           Code = "INTERNAL"
	InvalidArgument    Code = "INVALID_ARGUMENT"
	NotFound           Code = "NOT_FOUND"
	PermissionDenied   Code = "PERMISSION_DENIED"
	ResourceExhausted  Code = "RESOURCE_EXHAUSTED"
	Unauthenticated    Code = "UNAUTHENTICATED"
	Unavailable        Code = "UNAVAILABLE"
)

var httpStatus = map[Code]int{
	"OK":                http.StatusOK,
	"CANCELLED":         499,
	"UNKNOWN":           http.StatusInternalServerError,
	InvalidArgument:     http.StatusBadRequest,
	"DEADLINE_EXCEEDED": http.StatusGatewayTimeout,
	NotFound:            http.StatusNotFound,
	AlreadyExists:       http.StatusConflict,
	PermissionDenied:    http.StatusForbidden,
	ResourceExhausted:   http.StatusTooManyRequests,
	FailedPrecondition:  http.StatusBadRequest,
	Aborted:             http.StatusConflict,
	"OUT_OF_RANGE":      http.StatusBadRequest,
	"UNIMPLEMENTED":     http.StatusNotImplemented,
	Internal:            http.StatusInternalServerError,
	Unavailable:         http.StatusServiceUnavailable,
	"DATA_LOSS":         http.StatusInternalServerError,
	Unauthenticated:     http.StatusUnauthorized,
}

// HTTPStatus is the status google.rpc maps the code to; an unknown code is an internal error.
func (c Code) HTTPStatus() int {
	if status, ok := httpStatus[c]; ok {
		return status
	}
	return http.StatusInternalServerError
}

// Error is what a handler returns to answer a google.rpc.Status. Its message is fixed developer text: nothing of the
// request or of a dependency's answer goes into it.
type Error struct {
	Code    Code
	Reason  string
	Message string
}

func (e *Error) Error() string { return string(e.Code) + " " + e.Reason + ": " + e.Message }

// NewError returns an error with an AIP-193 reason (UPPER_SNAKE_CASE).
func NewError(code Code, reason, message string) *Error {
	return &Error{Code: code, Reason: reason, Message: message}
}

type errorInfo struct {
	Type   string `json:"@type"`
	Reason string `json:"reason"`
	Domain string `json:"domain"`
}

type statusBody struct {
	Error struct {
		Code    int         `json:"code"`
		Message string      `json:"message"`
		Status  Code        `json:"status"`
		Details []errorInfo `json:"details"`
	} `json:"error"`
}

func (m *Mux) writeError(w http.ResponseWriter, err error) {
	var answer *Error
	if !errors.As(err, &answer) && m.options.MapError != nil {
		answer = m.options.MapError(err)
	}
	if answer == nil {
		answer = NewError(Internal, m.options.ReasonPrefix+"INTERNAL_ERROR", "Internal "+m.options.Name+" error")
	}
	var body statusBody
	body.Error.Code = answer.Code.HTTPStatus()
	body.Error.Message = answer.Message
	body.Error.Status = answer.Code
	body.Error.Details = []errorInfo{{
		Type:   "type.googleapis.com/google.rpc.ErrorInfo",
		Reason: answer.Reason,
		Domain: m.options.Domain,
	}}
	raw, _ := json.Marshal(body)
	write(w, body.Error.Code, "application/json", nil, raw)
}
