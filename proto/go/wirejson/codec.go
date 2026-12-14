package wirejson

import (
	"bytes"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

const (
	timestampFullName = "google.protobuf.Timestamp"
	fieldMaskFullName = "google.protobuf.FieldMask"
	arrayIndexLimit   = uint64(math.MaxUint32)
)

var (
	rfc3339UTC    = regexp.MustCompile(`\A([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3}))?Z\z`)
	fieldMaskPath = regexp.MustCompile(`\A(?:[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*|\*)\z`)
)

func isWellKnown(desc protoreflect.MessageDescriptor) bool {
	name := string(desc.FullName())
	return name == timestampFullName || name == fieldMaskFullName
}

// Unmarshal parses wire JSON bytes into dst and validates all value rules.
func Unmarshal(data []byte, dst proto.Message, opts ReadOptions) (ReadResult, error) {
	parsed, err := parseJSON(data)
	if err != nil {
		return ReadResult{}, err
	}
	proto.Reset(dst)
	state := &readState{
		strict:    opts.Strict,
		required:  true,
		keyOrders: NewKeyOrders(),
	}
	if err := state.readMessage(dst.ProtoReflect(), parsed, fieldPath{}, opts.Partial); err != nil {
		return ReadResult{}, err
	}
	unrec := make(map[string]bool, len(state.unrecognized))
	for _, p := range state.unrecognized {
		unrec[p] = true
	}
	if err := checkMessageRules(dst.ProtoReflect(), "", ruleContext{
		lenient:      !opts.Strict,
		unrecognized: unrec,
	}); err != nil {
		return ReadResult{}, err
	}
	res := ReadResult{
		Unrecognized: state.unrecognized,
		KeyOrders:    state.keyOrders,
	}
	if res.Unrecognized == nil {
		res.Unrecognized = []string{}
	}
	return res, nil
}

// Marshal validates msg against its value rules and encodes it into compact wire JSON bytes.
// Any non-empty map annotated with (common.wire.v1.field).keep_order = true requires an explicit
// matching key slice in opts.KeyOrders; otherwise Marshal fails closed with *Error.
func Marshal(msg proto.Message, opts WriteOptions) ([]byte, error) {
	r := msg.ProtoReflect()
	if err := checkMessageRules(r, "", ruleContext{lenient: opts.Lenient}); err != nil {
		return nil, err
	}
	ws := &writeState{keyOrders: opts.KeyOrders}
	if err := ws.writeMessage(&ws.buf, r, ""); err != nil {
		return nil, err
	}
	return ws.buf.Bytes(), nil
}

type readState struct {
	strict       bool
	required     bool
	unrecognized []string
	keyOrders    *KeyOrders
}

func isNullable(field protoreflect.FieldDescriptor, cf *compiledField) bool {
	if !cf.required || field.IsList() || field.IsMap() {
		return false
	}
	switch field.Kind() {
	case protoreflect.EnumKind, protoreflect.MessageKind:
		return true
	default:
		return field.HasPresence()
	}
}

type fieldPath struct {
	wire  string
	order string
}

func (s *readState) readMessage(r protoreflect.Message, raw any, loc fieldPath, partial string) error {
	obj, ok := raw.(*jsonObject)
	if !ok {
		return newError("%s: not an object", nonEmptyPath(loc.wire))
	}
	cm, err := loadMessage(r.Descriptor())
	if err != nil {
		return err
	}
	for _, entry := range obj.Fields {
		childLoc := fieldPath{
			wire:  joinPath(loc.wire, entry.Key),
			order: joinPath(loc.order, entry.Key),
		}
		field, found := cm.byName[entry.Key]
		if !found {
			if s.strict {
				return newError("%s: unknown field", childLoc.wire)
			}
			s.unrecognized = append(s.unrecognized, childLoc.wire)
			continue
		}
		if err := s.readMessageField(r, field, entry.Value, childLoc, entry.Key == partial); err != nil {
			return err
		}
	}
	if s.required {
		for _, field := range cm.byNumber {
			cf, err := loadField(field)
			if err != nil {
				return err
			}
			if cf.required && !obj.Has(string(field.Name())) {
				return newError("%s: missing", joinPath(loc.wire, string(field.Name())))
			}
		}
	}
	return nil
}

func (s *readState) readMessageField(
	r protoreflect.Message,
	field protoreflect.FieldDescriptor,
	raw any,
	loc fieldPath,
	isPartial bool,
) error {
	if field.ContainingOneof() != nil && !field.ContainingOneof().IsSynthetic() {
		return newError("%s: oneof is not in the profile", loc.wire)
	}
	cf, err := loadField(field)
	if err != nil {
		return err
	}
	if raw == nil {
		if s.strict && !(cf.required && field.HasOptionalKeyword()) {
			return newError("%s: null", loc.wire)
		}
		if !isNullable(field, cf) {
			return newError("%s: wrong type", loc.wire)
		}
		return nil
	}
	if field.IsList() {
		return s.readListField(r.Mutable(field).List(), field, raw, loc)
	}
	if field.IsMap() {
		return s.readMapField(r.Mutable(field).Map(), field, cf, raw, loc)
	}
	childState := s
	if isPartial {
		childState = &readState{
			strict:       s.strict,
			required:     false,
			unrecognized: s.unrecognized,
			keyOrders:    s.keyOrders,
		}
	}
	val, set, err := childState.readValue(field, raw, loc)
	if isPartial {
		s.unrecognized = childState.unrecognized
	}
	if err != nil {
		return err
	}
	if set {
		r.Set(field, val)
	}
	return nil
}

func (s *readState) readListField(
	list protoreflect.List,
	field protoreflect.FieldDescriptor,
	raw any,
	loc fieldPath,
) error {
	arr, ok := raw.(jsonArray)
	if !ok {
		return newError("%s: not an array", loc.wire)
	}
	for i, item := range arr {
		itemLoc := fieldPath{
			wire:  fmt.Sprintf("%s[%d]", loc.wire, i),
			order: fmt.Sprintf("%s[%d]", loc.order, i),
		}
		val, set, err := s.readValue(field, item, itemLoc)
		if err != nil {
			return err
		}
		if set {
			list.Append(val)
		}
	}
	return nil
}

func (s *readState) readMapField(
	m protoreflect.Map,
	field protoreflect.FieldDescriptor,
	cf *compiledField,
	raw any,
	loc fieldPath,
) error {
	if field.MapKey().Kind() != protoreflect.StringKind {
		return newError("%s: only string map keys are in the profile", loc.wire)
	}
	obj, ok := raw.(*jsonObject)
	if !ok {
		return newError("%s: not an object", loc.wire)
	}
	entryWire := loc.wire + "{}"
	valField := field.MapValue()
	var keptKeys []string
	for _, entry := range obj.Fields {
		if entry.Value == nil {
			return newError("%s: wrong type", entryWire)
		}
		entryLoc := fieldPath{
			wire:  entryWire,
			order: fmt.Sprintf("%s[%q]", loc.order, entry.Key),
		}
		val, set, err := s.readValue(valField, entry.Value, entryLoc)
		if err != nil {
			return err
		}
		if set {
			m.Set(protoreflect.ValueOfString(entry.Key).MapKey(), val)
			keptKeys = append(keptKeys, entry.Key)
		}
	}
	if cf.keepOrder {
		s.keyOrders.Set(loc.order, keptKeys)
	}
	return nil
}

func (s *readState) readValue(
	field protoreflect.FieldDescriptor,
	raw any,
	loc fieldPath,
) (protoreflect.Value, bool, error) {
	at := loc.wire
	switch field.Kind() {
	case protoreflect.StringKind:
		str, ok := raw.(string)
		if !ok {
			return protoreflect.Value{}, false, newError("%s: wrong type", at)
		}
		return protoreflect.ValueOfString(str), true, nil
	case protoreflect.BoolKind:
		b, ok := raw.(bool)
		if !ok {
			return protoreflect.Value{}, false, newError("%s: wrong type", at)
		}
		return protoreflect.ValueOfBool(b), true, nil
	case protoreflect.Int32Kind, protoreflect.Sint32Kind, protoreflect.Sfixed32Kind:
		num, ok := raw.(jsonNumber)
		if !ok {
			return protoreflect.Value{}, false, newError("%s: wrong type", at)
		}
		v, ok := parseExactInt(num, math.MinInt32, math.MaxInt32)
		if !ok {
			return protoreflect.Value{}, false, newError("%s: wrong type", at)
		}
		return protoreflect.ValueOfInt32(int32(v)), true, nil
	case protoreflect.Uint32Kind, protoreflect.Fixed32Kind:
		num, ok := raw.(jsonNumber)
		if !ok {
			return protoreflect.Value{}, false, newError("%s: wrong type", at)
		}
		v, ok := parseExactInt(num, 0, math.MaxUint32)
		if !ok {
			return protoreflect.Value{}, false, newError("%s: wrong type", at)
		}
		return protoreflect.ValueOfUint32(uint32(v)), true, nil
	case protoreflect.DoubleKind:
		num, ok := raw.(jsonNumber)
		if !ok {
			return protoreflect.Value{}, false, newError("%s: wrong type", at)
		}
		v, ok := parseFiniteFloat(num)
		if !ok {
			return protoreflect.Value{}, false, newError("%s: wrong type", at)
		}
		return protoreflect.ValueOfFloat64(v), true, nil
	case protoreflect.EnumKind:
		return s.readEnumValue(field.Enum(), raw, at)
	case protoreflect.MessageKind:
		msg, err := s.readMessageValue(field.Message(), raw, loc)
		if err != nil {
			return protoreflect.Value{}, false, err
		}
		return protoreflect.ValueOfMessage(msg), true, nil
	default:
		return protoreflect.Value{}, false, newError("%s: scalar type %s is not in the profile", at, field.Kind())
	}
}

func (s *readState) readEnumValue(
	desc protoreflect.EnumDescriptor,
	raw any,
	at string,
) (protoreflect.Value, bool, error) {
	str, ok := raw.(string)
	if !ok {
		return protoreflect.Value{}, false, newError("%s: wrong type", at)
	}
	ce := loadEnum(desc)
	num, ok := ce.byName[str]
	if !ok {
		if s.strict || ce.closed {
			return protoreflect.Value{}, false, newError("%s: unknown enum value", at)
		}
		s.unrecognized = append(s.unrecognized, at)
		return protoreflect.Value{}, false, nil
	}
	return protoreflect.ValueOfEnum(num), true, nil
}

func (s *readState) readMessageValue(
	desc protoreflect.MessageDescriptor,
	raw any,
	loc fieldPath,
) (protoreflect.Message, error) {
	if string(desc.FullName()) == timestampFullName {
		return readTimestamp(desc, raw, loc.wire)
	}
	if string(desc.FullName()) == fieldMaskFullName {
		return readFieldMask(desc, raw, loc.wire)
	}
	msg := newMessageOf(desc)
	if err := s.readMessage(msg, raw, loc, ""); err != nil {
		return nil, err
	}
	return msg, nil
}

func readTimestamp(desc protoreflect.MessageDescriptor, raw any, at string) (protoreflect.Message, error) {
	s, ok := raw.(string)
	if !ok {
		return nil, newError("%s: not an RFC 3339 UTC timestamp", at)
	}
	m := rfc3339UTC.FindStringSubmatch(s)
	if m == nil {
		return nil, newError("%s: not an RFC 3339 UTC timestamp", at)
	}
	year, _ := strconv.Atoi(m[1])
	month, _ := strconv.Atoi(m[2])
	day, _ := strconv.Atoi(m[3])
	hour, _ := strconv.Atoi(m[4])
	minute, _ := strconv.Atoi(m[5])
	second, _ := strconv.Atoi(m[6])
	frac := m[7]
	if year < 1 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59 {
		return nil, newError("%s: not an RFC 3339 UTC timestamp", at)
	}
	t := time.Date(year, time.Month(month), day, hour, minute, second, 0, time.UTC)
	if t.Year() != year || int(t.Month()) != month || t.Day() != day ||
		t.Hour() != hour || t.Minute() != minute || t.Second() != second {
		return nil, newError("%s: not an RFC 3339 UTC timestamp", at)
	}
	millis := 0
	if frac != "" {
		padded := frac + strings.Repeat("0", 3-len(frac))
		millis, _ = strconv.Atoi(padded)
	}
	msg := newMessageOf(desc)
	msg.Set(desc.Fields().ByName("seconds"), protoreflect.ValueOfInt64(t.Unix()))
	msg.Set(desc.Fields().ByName("nanos"), protoreflect.ValueOfInt32(int32(millis*1_000_000)))
	return msg, nil
}

func readFieldMask(desc protoreflect.MessageDescriptor, raw any, at string) (protoreflect.Message, error) {
	s, ok := raw.(string)
	if !ok {
		return nil, newError("%s: not a field mask", at)
	}
	msg := newMessageOf(desc)
	if s == "" {
		return msg, nil
	}
	paths := strings.Split(s, ",")
	list := msg.Mutable(desc.Fields().ByName("paths")).List()
	for _, p := range paths {
		if !fieldMaskPath.MatchString(p) {
			return nil, newError("%s: not a field mask", at)
		}
		list.Append(protoreflect.ValueOfString(p))
	}
	return msg, nil
}

type writeState struct {
	buf       bytes.Buffer
	keyOrders *KeyOrders
}

func (ws *writeState) writeMessage(buf *bytes.Buffer, r protoreflect.Message, ordPath string) error {
	cm, err := loadMessage(r.Descriptor())
	if err != nil {
		return err
	}
	buf.WriteByte('{')
	first := true
	for _, field := range cm.byNumber {
		if field.ContainingOneof() != nil && !field.ContainingOneof().IsSynthetic() {
			return newError("%s: oneof is not in the profile", field.Name())
		}
		cf, err := loadField(field)
		if err != nil {
			return err
		}
		var valBuf bytes.Buffer
		emit, err := ws.writeFieldValue(&valBuf, r, field, cf, joinPath(ordPath, string(field.Name())))
		if err != nil {
			return err
		}
		if !emit {
			continue
		}
		if !first {
			buf.WriteByte(',')
		}
		first = false
		writeJSONString(buf, string(field.Name()))
		buf.WriteByte(':')
		buf.Write(valBuf.Bytes())
	}
	buf.WriteByte('}')
	return nil
}

func (ws *writeState) writeFieldValue(
	buf *bytes.Buffer,
	r protoreflect.Message,
	field protoreflect.FieldDescriptor,
	cf *compiledField,
	ordAt string,
) (bool, error) {
	if field.IsList() {
		return ws.writeListValue(buf, field, r.Get(field).List(), cf, ordAt)
	}
	if field.IsMap() {
		return ws.writeMapValue(buf, field, r.Get(field).Map(), cf, ordAt)
	}
	switch field.Kind() {
	case protoreflect.EnumKind:
		return writeEnumField(buf, field, r.Get(field).Enum(), cf.required)
	case protoreflect.MessageKind:
		if !r.Has(field) {
			if !cf.required {
				return false, nil
			}
			buf.WriteString("null")
			return true, nil
		}
		return true, ws.writeMessageValue(buf, r.Get(field).Message(), ordAt)
	default:
		if r.Has(field) {
			return true, writeScalarValue(buf, field, r.Get(field))
		}
		if !cf.required {
			return false, nil
		}
		if field.HasPresence() {
			buf.WriteString("null")
			return true, nil
		}
		return true, writeScalarValue(buf, field, r.Get(field))
	}
}

func writeEnumField(
	buf *bytes.Buffer,
	field protoreflect.FieldDescriptor,
	num protoreflect.EnumNumber,
	required bool,
) (bool, error) {
	if num == 0 {
		if !required {
			return false, nil
		}
		buf.WriteString("null")
		return true, nil
	}
	name, ok := WireName(field.Enum(), num)
	if !ok {
		return false, newError("%s: no wire name for enum number %d", field.Name(), num)
	}
	writeJSONString(buf, name)
	return true, nil
}

func (ws *writeState) writeListValue(
	buf *bytes.Buffer,
	field protoreflect.FieldDescriptor,
	list protoreflect.List,
	cf *compiledField,
	ordAt string,
) (bool, error) {
	if list.Len() == 0 && !cf.required && !cf.writeEmpty {
		return false, nil
	}
	buf.WriteByte('[')
	for i := 0; i < list.Len(); i++ {
		if i > 0 {
			buf.WriteByte(',')
		}
		item := list.Get(i)
		switch field.Kind() {
		case protoreflect.MessageKind:
			if err := ws.writeMessageValue(buf, item.Message(), fmt.Sprintf("%s[%d]", ordAt, i)); err != nil {
				return false, err
			}
		case protoreflect.EnumKind:
			if _, err := writeEnumField(buf, field, item.Enum(), true); err != nil {
				return false, err
			}
		default:
			if err := writeScalarValue(buf, field, item); err != nil {
				return false, err
			}
		}
	}
	buf.WriteByte(']')
	return true, nil
}

func (ws *writeState) writeMapValue(
	buf *bytes.Buffer,
	field protoreflect.FieldDescriptor,
	m protoreflect.Map,
	cf *compiledField,
	ordAt string,
) (bool, error) {
	if field.MapKey().Kind() != protoreflect.StringKind {
		return false, newError("%s: only string map keys are in the profile", field.Name())
	}
	if m.Len() == 0 {
		if !cf.required && !cf.writeEmpty {
			return false, nil
		}
		buf.WriteString("{}")
		return true, nil
	}
	keys, err := ws.resolveMapWriteOrder(m, cf.keepOrder, ordAt)
	if err != nil {
		return false, err
	}
	valField := field.MapValue()
	buf.WriteByte('{')
	for i, key := range keys {
		if i > 0 {
			buf.WriteByte(',')
		}
		writeJSONString(buf, key)
		buf.WriteByte(':')
		val := m.Get(protoreflect.ValueOfString(key).MapKey())
		if err := ws.writeMapEntryValue(buf, field, valField, val, fmt.Sprintf("%s[%q]", ordAt, key)); err != nil {
			return false, err
		}
	}
	buf.WriteByte('}')
	return true, nil
}

func (ws *writeState) writeMapEntryValue(
	buf *bytes.Buffer,
	mapField protoreflect.FieldDescriptor,
	valField protoreflect.FieldDescriptor,
	val protoreflect.Value,
	ordAt string,
) error {
	switch valField.Kind() {
	case protoreflect.MessageKind:
		return ws.writeMessageValue(buf, val.Message(), ordAt)
	case protoreflect.EnumKind:
		if val.Enum() == 0 {
			return newError("%s: a map value cannot be the zero enum value", mapField.Name())
		}
		_, err := writeEnumField(buf, valField, val.Enum(), true)
		return err
	default:
		return writeScalarValue(buf, valField, val)
	}
}

// resolveMapWriteOrder computes the wire key order for a non-empty map.
// For keep_order maps, an explicit key slice matching the exact map keys must be present in ws.keyOrders;
// missing or mismatched key orders fail closed rather than falling back to canonical order.
func (ws *writeState) resolveMapWriteOrder(m protoreflect.Map, keepOrder bool, ordAt string) ([]string, error) {
	if !keepOrder {
		return sortedCanonicalMapKeys(m), nil
	}
	explicit, ok := ws.keyOrders.Get(ordAt)
	if !ok {
		return nil, newError("%s: keep_order map requires explicit KeyOrders", ordAt)
	}
	if len(explicit) != m.Len() {
		return nil, newError("%s: keep_order KeyOrders length mismatch", ordAt)
	}
	seen := make(map[string]bool, len(explicit))
	for _, k := range explicit {
		if seen[k] || !m.Has(protoreflect.ValueOfString(k).MapKey()) {
			return nil, newError("%s: keep_order KeyOrders does not match map keys", ordAt)
		}
		seen[k] = true
	}
	return orderKeepOrderKeys(explicit), nil
}

func (ws *writeState) writeMessageValue(buf *bytes.Buffer, r protoreflect.Message, ordAt string) error {
	name := string(r.Descriptor().FullName())
	if name == timestampFullName {
		return writeTimestamp(buf, r)
	}
	if name == fieldMaskFullName {
		return writeFieldMask(buf, r)
	}
	return ws.writeMessage(buf, r, ordAt)
}

func writeTimestamp(buf *bytes.Buffer, r protoreflect.Message) error {
	desc := r.Descriptor()
	secs := r.Get(desc.Fields().ByName("seconds")).Int()
	nanos := r.Get(desc.Fields().ByName("nanos")).Int()
	t := time.Unix(secs, nanos).UTC()
	formatted := t.Format("2006-01-02T15:04:05.000Z")
	formatted = strings.TrimSuffix(formatted, ".000Z")
	if !strings.HasSuffix(formatted, "Z") {
		formatted += "Z"
	}
	writeJSONString(buf, formatted)
	return nil
}

func writeFieldMask(buf *bytes.Buffer, r protoreflect.Message) error {
	list := r.Get(r.Descriptor().Fields().ByName("paths")).List()
	paths := make([]string, list.Len())
	for i := 0; i < list.Len(); i++ {
		p := list.Get(i).String()
		if !fieldMaskPath.MatchString(p) {
			return newError("%s: a field mask path is malformed", fieldMaskFullName)
		}
		paths[i] = p
	}
	writeJSONString(buf, strings.Join(paths, ","))
	return nil
}

func writeScalarValue(buf *bytes.Buffer, field protoreflect.FieldDescriptor, val protoreflect.Value) error {
	switch field.Kind() {
	case protoreflect.StringKind:
		writeJSONString(buf, val.String())
		return nil
	case protoreflect.BoolKind:
		if val.Bool() {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
		return nil
	case protoreflect.Int32Kind, protoreflect.Sint32Kind, protoreflect.Sfixed32Kind:
		buf.WriteString(strconv.FormatInt(val.Int(), 10))
		return nil
	case protoreflect.Uint32Kind, protoreflect.Fixed32Kind:
		buf.WriteString(strconv.FormatUint(val.Uint(), 10))
		return nil
	case protoreflect.DoubleKind:
		s, err := formatDouble(val.Float())
		if err != nil {
			return newError("%s: not a finite number", field.Name())
		}
		buf.WriteString(s)
		return nil
	default:
		return newError("%s: scalar type %s is not in the profile", field.Name(), field.Kind())
	}
}

func parseArrayIndex(key string) (uint64, bool) {
	if key == "" || len(key) > 10 {
		return 0, false
	}
	if len(key) > 1 && key[0] == '0' {
		return 0, false
	}
	for i := 0; i < len(key); i++ {
		if key[i] < '0' || key[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseUint(key, 10, 64)
	if err != nil || n >= arrayIndexLimit {
		return 0, false
	}
	return n, true
}

func sortedCanonicalMapKeys(m protoreflect.Map) []string {
	keys := make([]string, 0, m.Len())
	m.Range(func(k protoreflect.MapKey, _ protoreflect.Value) bool {
		keys = append(keys, k.String())
		return true
	})
	sort.Slice(keys, func(i, j int) bool {
		ai, okI := parseArrayIndex(keys[i])
		aj, okJ := parseArrayIndex(keys[j])
		if okI != okJ {
			return okI
		}
		if okI {
			return ai < aj
		}
		return keys[i] < keys[j]
	})
	return keys
}

func orderKeepOrderKeys(explicit []string) []string {
	type idxKey struct {
		idx uint64
		key string
	}
	var indices []idxKey
	var rest []string
	for _, k := range explicit {
		if n, ok := parseArrayIndex(k); ok {
			indices = append(indices, idxKey{idx: n, key: k})
		} else {
			rest = append(rest, k)
		}
	}
	sort.Slice(indices, func(i, j int) bool { return indices[i].idx < indices[j].idx })
	out := make([]string, 0, len(explicit))
	for _, item := range indices {
		out = append(out, item.key)
	}
	return append(out, rest...)
}

func newMessageOf(desc protoreflect.MessageDescriptor) protoreflect.Message {
	mt, err := findMessageType(desc)
	if err == nil {
		return mt.New()
	}
	panic(fmt.Sprintf("wirejson: unregistered message type %s", desc.FullName()))
}
