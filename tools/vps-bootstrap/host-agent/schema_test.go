package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"slices"
	"testing"
)

// The JSON Schema keywords the contract's schemas use (status, arm and refusal), checked the same way here: type
// (object, array, string, integer), required, properties with additionalProperties false, enum, const, pattern,
// minimum, maximum, items and uniqueItems. A schema that uses another keyword fails the test, so the three stay within
// what this checks.

// jsonSchema is one schema node.
type jsonSchema struct {
	Schema               string                 `json:"$schema"`
	ID                   string                 `json:"$id"`
	Title                string                 `json:"title"`
	Description          string                 `json:"description"`
	Type                 string                 `json:"type"`
	AdditionalProperties *bool                  `json:"additionalProperties"`
	Required             []string               `json:"required"`
	Properties           map[string]*jsonSchema `json:"properties"`
	Enum                 []string               `json:"enum"`
	Const                *string                `json:"const"`
	Pattern              string                 `json:"pattern"`
	Minimum              *float64               `json:"minimum"`
	Maximum              *float64               `json:"maximum"`
	Items                *jsonSchema            `json:"items"`
	UniqueItems          bool                   `json:"uniqueItems"`
}

// loadSchema reads one of the contract's schemas strictly: an unknown keyword is a failure.
func loadSchema(t testing.TB, name string) *jsonSchema {
	t.Helper()
	var schema jsonSchema
	if err := decodeOne(fixtureBytes(t, name), &schema, true); err != nil {
		t.Fatalf("%s uses a keyword this checker does not know: %v", name, err)
	}
	if schema.Type != "object" || schema.AdditionalProperties == nil || *schema.AdditionalProperties {
		t.Fatalf("%s is not a closed object", name)
	}
	return &schema
}

// schemaProblem is the first way raw breaks schema, or "".
func schemaProblem(schema *jsonSchema, raw []byte) string {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if decoder.Decode(&value) != nil {
		return "not JSON"
	}
	return schemaValueProblem(schema, value)
}

func schemaValueProblem(schema *jsonSchema, value any) string {
	switch typed := value.(type) {
	case map[string]any:
		return schemaObjectProblem(schema, typed)
	case []any:
		return schemaArrayProblem(schema, typed)
	case json.Number:
		return schemaNumberProblem(schema, typed)
	case string:
		return schemaStringProblem(schema, typed)
	}
	return "a value of another type"
}

func schemaObjectProblem(schema *jsonSchema, fields map[string]any) string {
	if schema.Type != "object" {
		return "an object"
	}
	for _, key := range schema.Required {
		if _, ok := fields[key]; !ok {
			return "missing " + key
		}
	}
	for key, value := range fields {
		property, ok := schema.Properties[key]
		if !ok {
			return "extra " + key
		}
		if problem := schemaValueProblem(property, value); problem != "" {
			return key + ": " + problem
		}
	}
	return ""
}

func schemaArrayProblem(schema *jsonSchema, items []any) string {
	if schema.Type != "array" {
		return "an array"
	}
	seen := map[string]bool{}
	for index, item := range items {
		if problem := schemaValueProblem(schema.Items, item); problem != "" {
			return fmt.Sprintf("[%d]: %s", index, problem)
		}
		key := fmt.Sprint(item)
		if schema.UniqueItems && seen[key] {
			return "a repeated item"
		}
		seen[key] = true
	}
	return ""
}

func schemaNumberProblem(schema *jsonSchema, number json.Number) string {
	parsed, err := number.Float64()
	switch {
	case schema.Type != "integer":
		return "a number"
	case err != nil || parsed != math.Trunc(parsed):
		return "not an integer"
	case schema.Minimum != nil && parsed < *schema.Minimum, schema.Maximum != nil && parsed > *schema.Maximum:
		return "out of range"
	}
	return ""
}

func schemaStringProblem(schema *jsonSchema, text string) string {
	switch {
	case schema.Type != "string" && schema.Type != "":
		return "a string"
	case schema.Type == "" && len(schema.Enum) == 0 && schema.Const == nil:
		return "a string where the schema names no type"
	case len(schema.Enum) > 0 && !slices.Contains(schema.Enum, text):
		return "not in the enum"
	case schema.Const != nil && text != *schema.Const:
		return "not the constant"
	case schema.Pattern != "" && !regexp.MustCompile(schema.Pattern).MatchString(text):
		return "breaks the pattern"
	}
	return ""
}

// checkSchema fails the test when raw breaks the named schema.
func checkSchema(t testing.TB, name string, raw []byte) {
	t.Helper()
	if problem := schemaProblem(loadSchema(t, name), raw); problem != "" {
		t.Errorf("%s breaks %s: %s", raw, name, problem)
	}
}

// The arm's report and refusal fixtures are what their schemas allow, and the checker refuses what they do not.
func TestArmSchemas(t *testing.T) {
	checkSchema(t, "arm.schema.json", fixtureBytes(t, "arm.json"))
	checkSchema(t, "arm-refusal.schema.json", fixtureBytes(t, "arm-refusal.json"))
	arm := loadSchema(t, "arm.schema.json")
	refusal := loadSchema(t, "arm-refusal.schema.json")
	cases := []struct {
		schema *jsonSchema
		raw    string
	}{
		{arm, `{"cleared":["STAGE_MISSING","STAGE_MISSING"],"epoch":1,"floor_epoch":1,"floor_sequence":1,` +
			`"mode":"first","protocol":"host-converge-v1","sequence":1,"source_sha":"` + fortyHex + `",` +
			`"unverified":[],"updated":"2026-12-15T00:00:00Z"}`},
		{arm, `{"cleared":[],"epoch":0,"floor_epoch":1,"floor_sequence":1,"mode":"first",` +
			`"protocol":"host-converge-v1","sequence":1,"source_sha":"` + fortyHex + `","unverified":[],` +
			`"updated":"2026-12-15T00:00:00Z"}`},
		{arm, `{"cleared":[],"epoch":1,"floor_epoch":1,"floor_sequence":1,"mode":"other",` +
			`"protocol":"host-converge-v1","sequence":1,"source_sha":"` + fortyHex + `","unverified":[],` +
			`"updated":"2026-12-15T00:00:00Z"}`},
		{refusal, `{"code":"ARMED","protocol":"host-converge-v1","refused":[],"sequence":1,` +
			`"source_sha":"` + fortyHex + `","updated":"2026-12-15T00:00:00Z"}`},
		{refusal, `{"code":"ARM_BASELINE_UNKNOWN","protocol":"host-converge-v1",` +
			`"refused":[{"category":"k3s_config","sha256":"x"}],"sequence":1,"source_sha":"` + fortyHex + `",` +
			`"updated":"2026-12-15T00:00:00Z"}`},
		{refusal, `{"code":"ARM_BASELINE_UNKNOWN","protocol":"host-converge-v1","refused":[{"category":"k3s_config"}],` +
			`"sequence":1,"source_sha":"` + fortyHex + `","updated":"2026-12-15T00:00:00Z"}`},
	}
	for _, tc := range cases {
		if schemaProblem(tc.schema, []byte(tc.raw)) == "" {
			t.Errorf("accepted %s", tc.raw)
		}
	}
}

// fortyHex is a synthetic commit.
const fortyHex = "45afe59ffdc2ad5213cf9b4f8ec85ae93b1abd6b"
