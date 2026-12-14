// Package wirejson implements the repository's wire JSON profile (proto/README.md) directly over
// google.golang.org/protobuf protoreflect descriptors and (common.wire.v1.*) options, with no custom
// Go code generator.
package wirejson

import (
	"fmt"
	"slices"
)

// Error indicates a wire JSON document or protobuf message violated the wire JSON profile or its value rules.
// Messages contain only field paths and rule names, never untrusted field values.
type Error struct {
	Message string
}

func (e *Error) Error() string {
	return e.Message
}

func newError(format string, args ...any) error {
	return &Error{Message: fmt.Sprintf(format, args...)}
}

// KeyOrders holds explicit key orderings for map fields annotated with (common.wire.v1.field).keep_order = true.
//
// Because Go maps do not preserve insertion order, Unmarshal populates KeyOrders from the wire object order and
// Marshal requires an explicit entry for every non-empty keep_order map (failing closed rather than falling back
// to lexicographical order).
type KeyOrders struct {
	entries map[string][]string
}

// NewKeyOrders returns an empty KeyOrders handle.
func NewKeyOrders() *KeyOrders {
	return &KeyOrders{entries: make(map[string][]string)}
}

// Set records the explicit key order for a keep_order map at path (e.g. "counters", "items[0].metrics").
func (k *KeyOrders) Set(path string, keys []string) {
	if k.entries == nil {
		k.entries = make(map[string][]string)
	}
	k.entries[path] = slices.Clone(keys)
}

// Get returns a copy of the recorded key order for path.
func (k *KeyOrders) Get(path string) ([]string, bool) {
	if k == nil || k.entries == nil {
		return nil, false
	}
	keys, ok := k.entries[path]
	if !ok {
		return nil, false
	}
	return slices.Clone(keys), true
}

// ReadOptions controls Unmarshal behavior.
type ReadOptions struct {
	// Strict refuses unknown fields, unknown enum names and null on non-optional fields (inputs).
	// When false (outputs), unknown fields and open unknown enum names are recorded in ReadResult.Unrecognized.
	Strict bool
	// Partial names a top-level message field whose value is read without checking REQUIRED at any depth
	// (used for AIP-134 partial updates with a FieldMask).
	Partial string
}

// ReadResult holds sideband metadata produced by Unmarshal.
type ReadResult struct {
	// Unrecognized lists field paths skipped in lenient mode (unknown fields and unknown open enum names).
	Unrecognized []string
	// KeyOrders captures the exact wire key order of every keep_order map encountered while reading.
	KeyOrders *KeyOrders
}

// WriteOptions controls Marshal behavior.
type WriteOptions struct {
	// Lenient permits writing values outside an `open` allowed list (for messages read leniently and passed on).
	Lenient bool
	// KeyOrders supplies explicit key orderings for every non-empty keep_order map in the message.
	// Passing nil or omitting a non-empty keep_order map fails closed with *Error.
	KeyOrders *KeyOrders
}
