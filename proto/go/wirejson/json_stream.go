package wirejson

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"math/big"
	"strconv"
	"strings"
)

type jsonField struct {
	Key   string
	Value any
}

type jsonObject struct {
	Fields []jsonField
	Index  map[string]int
}

func (o *jsonObject) Has(key string) bool {
	_, ok := o.Index[key]
	return ok
}

type jsonArray []any

type jsonNumber string

// parseJSON parses raw UTF-8 JSON bytes via a streaming encoding/json.Decoder, preserving object key order,
// preserving exact number lexemes, rejecting duplicate keys in every object and rejecting trailing data.
func parseJSON(data []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	val, err := readJSONValue(dec, "")
	if err != nil {
		return nil, err
	}
	var trailing json.RawMessage
	if err := dec.Decode(&trailing); err != io.EOF {
		return nil, newError("$: trailing JSON data")
	}
	return val, nil
}

func readJSONValue(dec *json.Decoder, path string) (any, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, newError("%s: invalid JSON", nonEmptyPath(path))
	}
	return readJSONToken(dec, tok, path)
}

func readJSONToken(dec *json.Decoder, tok json.Token, path string) (any, error) {
	switch v := tok.(type) {
	case json.Delim:
		if v == '{' {
			return readJSONObject(dec, path)
		}
		if v == '[' {
			return readJSONArray(dec, path)
		}
		return nil, newError("%s: unexpected delimiter", nonEmptyPath(path))
	case json.Number:
		return jsonNumber(v.String()), nil
	case string, bool, nil:
		return v, nil
	default:
		return nil, newError("%s: unexpected JSON token", nonEmptyPath(path))
	}
}

func readJSONObject(dec *json.Decoder, path string) (*jsonObject, error) {
	obj := &jsonObject{Index: make(map[string]int)}
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return nil, newError("%s: invalid JSON object key", nonEmptyPath(path))
		}
		key, ok := keyTok.(string)
		if !ok {
			return nil, newError("%s: object key is not a string", nonEmptyPath(path))
		}
		childPath := joinPath(path, key)
		if _, dup := obj.Index[key]; dup {
			return nil, newError("%s: duplicate key", childPath)
		}
		val, err := readJSONValue(dec, childPath)
		if err != nil {
			return nil, err
		}
		obj.Index[key] = len(obj.Fields)
		obj.Fields = append(obj.Fields, jsonField{Key: key, Value: val})
	}
	endTok, err := dec.Token()
	if err != nil || endTok != json.Delim('}') {
		return nil, newError("%s: unterminated JSON object", nonEmptyPath(path))
	}
	return obj, nil
}

func readJSONArray(dec *json.Decoder, path string) (jsonArray, error) {
	var arr jsonArray
	for dec.More() {
		val, err := readJSONValue(dec, path)
		if err != nil {
			return nil, err
		}
		arr = append(arr, val)
	}
	endTok, err := dec.Token()
	if err != nil || endTok != json.Delim(']') {
		return nil, newError("%s: unterminated JSON array", nonEmptyPath(path))
	}
	if arr == nil {
		arr = jsonArray{}
	}
	return arr, nil
}

func parseExactInt(raw jsonNumber, minVal, maxVal int64) (int64, bool) {
	r, ok := new(big.Rat).SetString(string(raw))
	if !ok || !r.IsInt() {
		return 0, false
	}
	i := r.Num()
	if !i.IsInt64() {
		return 0, false
	}
	v := i.Int64()
	if v < minVal || v > maxVal {
		return 0, false
	}
	return v, true
}

func parseFiniteFloat(raw jsonNumber) (float64, bool) {
	v, err := strconv.ParseFloat(string(raw), 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, false
	}
	return v, true
}

// writeJSONString writes s as a JSON string without HTML-escaping '<', '>', '&', matching JS JSON.stringify
// and Python json.dumps(..., ensure_ascii=False).
func writeJSONString(buf *bytes.Buffer, s string) {
	var tmp bytes.Buffer
	enc := json.NewEncoder(&tmp)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	out := tmp.Bytes()
	if len(out) > 0 && out[len(out)-1] == '\n' {
		out = out[:len(out)-1]
	}
	buf.Write(out)
}

const exactIntegerLimit = float64(int64(1) << 53)

// formatDouble formats a finite float64 matching ES6 JSON.stringify / Python wire_json._double_out.
func formatDouble(v float64) (string, error) {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return "", newError("not a finite number")
	}
	if v == 0 {
		return "0", nil
	}
	if math.Trunc(v) == v && math.Abs(v) < exactIntegerLimit {
		return strconv.FormatInt(int64(v), 10), nil
	}
	neg := v < 0
	abs := math.Abs(v)
	raw := strconv.FormatFloat(abs, 'e', -1, 64)
	mantissa, expStr, _ := strings.Cut(raw, "e")
	exp, _ := strconv.Atoi(expStr)
	digits := strings.ReplaceAll(mantissa, ".", "")
	var out string
	if exp >= -6 && exp < 21 {
		out = formatFixedES6(digits, exp)
	} else {
		out = formatSciES6(digits, exp)
	}
	if neg {
		return "-" + out, nil
	}
	return out, nil
}

func formatFixedES6(digits string, exp int) string {
	if exp < 0 {
		return "0." + strings.Repeat("0", -exp-1) + digits
	}
	intLen := exp + 1
	if intLen >= len(digits) {
		return digits + strings.Repeat("0", intLen-len(digits))
	}
	return digits[:intLen] + "." + digits[intLen:]
}

func formatSciES6(digits string, exp int) string {
	var b strings.Builder
	b.WriteByte(digits[0])
	if len(digits) > 1 {
		b.WriteByte('.')
		b.WriteString(digits[1:])
	}
	if exp >= 0 {
		b.WriteString("e+")
		b.WriteString(strconv.Itoa(exp))
	} else {
		b.WriteString("e")
		b.WriteString(strconv.Itoa(exp))
	}
	return b.String()
}

func nonEmptyPath(path string) string {
	if path == "" {
		return "$"
	}
	return path
}

func joinPath(path, name string) string {
	if path == "" {
		return name
	}
	return path + "." + name
}
