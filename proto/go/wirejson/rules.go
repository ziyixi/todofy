package wirejson

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	wirepb "github.com/ziyixi/todofy/proto/common/wire/v1"
	"google.golang.org/genproto/googleapis/api/annotations"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

type compiledFormat struct {
	name      string
	regex     *regexp.Regexp
	maxLength int
}

type compiledBounds struct {
	allowed map[string]bool
	hasMin  bool
	minVal  float64
	hasMax  bool
	maxVal  float64
}

type compiledCase struct {
	when     map[string]bool
	presence wirepb.Presence
	bounds   compiledBounds
	empty    bool
}

type compiledField struct {
	required     bool
	format       *compiledFormat
	bounds       compiledBounds
	open         bool
	maxItems     int
	unique       bool
	keyFormat    *compiledFormat
	requiredKeys []string
	keepOrder    bool
	cases        []compiledCase
	otherwise    wirepb.Presence
	nonNull      bool
	writeEmpty   bool
	presentWhen  protoreflect.FieldDescriptor
	hasRule      bool
}

type compiledAnyMatch struct {
	fields []protoreflect.FieldDescriptor
	format *compiledFormat
	rule   string
}

type compiledMessage struct {
	byNumber      []protoreflect.FieldDescriptor
	byName        map[string]protoreflect.FieldDescriptor
	discriminator protoreflect.FieldDescriptor
	anyMatch      []compiledAnyMatch
}

type compiledEnum struct {
	closed  bool
	byName  map[string]protoreflect.EnumNumber
	byValue map[protoreflect.EnumNumber]string
}

var (
	fileFormatsCache sync.Map // protoreflect.FileDescriptor -> map[string]*compiledFormat
	fieldCache       sync.Map // protoreflect.FieldDescriptor -> *compiledField
	messageCache     sync.Map // protoreflect.MessageDescriptor -> *compiledMessage
	enumCache        sync.Map // protoreflect.EnumDescriptor -> *compiledEnum
	rulelessCache    sync.Map // protoreflect.MessageDescriptor -> bool
)

// FormatMatches checks whether value matches the named (common.wire.v1.formats) rule of file.
func FormatMatches(file protoreflect.FileDescriptor, name, value string) (bool, error) {
	formats, err := loadFileFormats(file)
	if err != nil {
		return false, err
	}
	format, ok := formats[name]
	if !ok {
		return false, newError("no format %s in %s", name, file.Path())
	}
	return matchFormat(format, value), nil
}

// FieldRules returns the raw (common.wire.v1.field) option on a field, or an empty Field if none is set.
func FieldRules(field protoreflect.FieldDescriptor) *wirepb.Field {
	opts := field.Options()
	if opts == nil || !proto.HasExtension(opts, wirepb.E_Field) {
		return &wirepb.Field{}
	}
	v, ok := proto.GetExtension(opts, wirepb.E_Field).(*wirepb.Field)
	if !ok || v == nil {
		return &wirepb.Field{}
	}
	return v
}

// WireName returns the wire name of an enum value, or ("", false) for the zero value or unknown numbers.
func WireName(desc protoreflect.EnumDescriptor, num protoreflect.EnumNumber) (string, bool) {
	if num == 0 {
		return "", false
	}
	name, ok := loadEnum(desc).byValue[num]
	return name, ok
}

// WireNumber returns the enum number matching an exact wire name, or (0, false) if unknown.
func WireNumber(desc protoreflect.EnumDescriptor, name string) (protoreflect.EnumNumber, bool) {
	num, ok := loadEnum(desc).byName[name]
	return num, ok
}

func loadEnum(desc protoreflect.EnumDescriptor) *compiledEnum {
	if cached, ok := enumCache.Load(desc); ok {
		return cached.(*compiledEnum)
	}
	prefix := enumPrefix(string(desc.Name()))
	ce := &compiledEnum{
		byName:  make(map[string]protoreflect.EnumNumber),
		byValue: make(map[protoreflect.EnumNumber]string),
	}
	if opts := desc.Options(); opts != nil && proto.HasExtension(opts, wirepb.E_Closed) {
		if closed, ok := proto.GetExtension(opts, wirepb.E_Closed).(bool); ok {
			ce.closed = closed
		}
	}
	vals := desc.Values()
	for i := 0; i < vals.Len(); i++ {
		val := vals.Get(i)
		if val.Number() == 0 {
			continue
		}
		raw := string(val.Name())
		wire := strings.ToLower(strings.TrimPrefix(raw, prefix))
		ce.byName[wire] = val.Number()
		ce.byValue[val.Number()] = wire
	}
	actual, _ := enumCache.LoadOrStore(desc, ce)
	return actual.(*compiledEnum)
}

func enumPrefix(name string) string {
	var b strings.Builder
	for i, r := range name {
		if i > 0 && unicode.IsUpper(r) {
			b.WriteByte('_')
		}
		b.WriteRune(unicode.ToUpper(r))
	}
	b.WriteByte('_')
	return b.String()
}

func loadFileFormats(file protoreflect.FileDescriptor) (map[string]*compiledFormat, error) {
	if cached, ok := fileFormatsCache.Load(file); ok {
		return cached.(map[string]*compiledFormat), nil
	}
	formats := make(map[string]*compiledFormat)
	if opts := file.Options(); opts != nil && proto.HasExtension(opts, wirepb.E_Formats) {
		raw, _ := proto.GetExtension(opts, wirepb.E_Formats).([]*wirepb.Format)
		for _, f := range raw {
			re, err := compileWirePattern(f.GetPattern())
			if err != nil {
				return nil, newError("%s: invalid format %s: %v", file.Path(), f.GetName(), err)
			}
			formats[f.GetName()] = &compiledFormat{
				name:      f.GetName(),
				regex:     re,
				maxLength: int(f.GetMaxLength()),
			}
		}
	}
	actual, _ := fileFormatsCache.LoadOrStore(file, formats)
	return actual.(map[string]*compiledFormat), nil
}

// compileWirePattern compiles a common.wire.v1.Format pattern anchored over the whole string.
// RE2 caps repeat counts at 1000, so larger {m,n} bounds (such as {16,1800}) are expanded into equivalent
// bounded chunks before compilation.
func compileWirePattern(pattern string) (*regexp.Regexp, error) {
	expanded := expandLargeRepeats(pattern)
	return regexp.Compile(`\A(?:` + expanded + `)\z`)
}

func expandLargeRepeats(pattern string) string {
	if !strings.Contains(pattern, "{") {
		return pattern
	}
	var out strings.Builder
	i := 0
	for i < len(pattern) {
		atomEnd := scanAtomEnd(pattern, i)
		atom := pattern[i:atomEnd]
		if atomEnd < len(pattern) && pattern[atomEnd] == '{' {
			if closeIdx, lo, hi, ok := parseBraceRepeat(pattern, atomEnd); ok && hi > 1000 {
				out.WriteString(emitChunkedRepeat(atom, lo, hi))
				i = closeIdx + 1
				continue
			}
		}
		out.WriteString(atom)
		i = atomEnd
	}
	return out.String()
}

func scanAtomEnd(pattern string, start int) int {
	switch pattern[start] {
	case '\\':
		if start+1 < len(pattern) {
			return start + 2
		}
		return start + 1
	case '[':
		for j := start + 1; j < len(pattern); j++ {
			if pattern[j] == '\\' && j+1 < len(pattern) {
				j++
				continue
			}
			if pattern[j] == ']' {
				return j + 1
			}
		}
		return len(pattern)
	case '(':
		depth := 0
		for j := start; j < len(pattern); j++ {
			if pattern[j] == '\\' && j+1 < len(pattern) {
				j++
				continue
			}
			if pattern[j] == '(' {
				depth++
			} else if pattern[j] == ')' {
				depth--
				if depth == 0 {
					return j + 1
				}
			}
		}
		return len(pattern)
	default:
		_, size := utf8.DecodeRuneInString(pattern[start:])
		return start + size
	}
}

func parseBraceRepeat(pattern string, start int) (int, int, int, bool) {
	end := strings.IndexByte(pattern[start:], '}')
	if end < 0 {
		return 0, 0, 0, false
	}
	closeIdx := start + end
	inner := pattern[start+1 : closeIdx]
	loStr, hiStr, hasComma := strings.Cut(inner, ",")
	lo, err := strconv.Atoi(loStr)
	if err != nil || lo < 0 {
		return 0, 0, 0, false
	}
	if !hasComma {
		return closeIdx, lo, lo, true
	}
	if hiStr == "" {
		return 0, 0, 0, false
	}
	hi, err := strconv.Atoi(hiStr)
	if err != nil || hi < lo {
		return 0, 0, 0, false
	}
	return closeIdx, lo, hi, true
}

func emitChunkedRepeat(atom string, lo, hi int) string {
	var b strings.Builder
	remLo, remHi := lo, hi
	for remHi > 0 {
		chunkHi := min(remHi, 1000)
		chunkLo := min(remLo, chunkHi)
		if chunkLo == chunkHi {
			fmt.Fprintf(&b, "%s{%d}", atom, chunkLo)
		} else {
			fmt.Fprintf(&b, "%s{%d,%d}", atom, chunkLo, chunkHi)
		}
		remLo -= chunkLo
		remHi -= chunkHi
	}
	return b.String()
}

func matchFormat(f *compiledFormat, value string) bool {
	if !f.regex.MatchString(value) {
		return false
	}
	return f.maxLength == 0 || utf8.RuneCountInString(value) <= f.maxLength
}

func isFieldRequired(field protoreflect.FieldDescriptor) bool {
	opts := field.Options()
	if opts == nil || !proto.HasExtension(opts, annotations.E_FieldBehavior) {
		return false
	}
	behaviors, _ := proto.GetExtension(opts, annotations.E_FieldBehavior).([]annotations.FieldBehavior)
	for _, b := range behaviors {
		if b == annotations.FieldBehavior_REQUIRED {
			return true
		}
	}
	return false
}

func makeBounds(allowed []string, minPtr, maxPtr *float64) compiledBounds {
	b := compiledBounds{}
	if len(allowed) > 0 {
		b.allowed = make(map[string]bool, len(allowed))
		for _, v := range allowed {
			b.allowed[v] = true
		}
	}
	if minPtr != nil {
		b.hasMin = true
		b.minVal = *minPtr
	}
	if maxPtr != nil {
		b.hasMax = true
		b.maxVal = *maxPtr
	}
	return b
}

func loadField(field protoreflect.FieldDescriptor) (*compiledField, error) {
	if cached, ok := fieldCache.Load(field); ok {
		return cached.(*compiledField), nil
	}
	cf := &compiledField{required: isFieldRequired(field)}
	opts := field.Options()
	if opts != nil && proto.HasExtension(opts, wirepb.E_Field) {
		raw, _ := proto.GetExtension(opts, wirepb.E_Field).(*wirepb.Field)
		if raw != nil {
			if err := populateCompiledField(cf, field, raw); err != nil {
				return nil, err
			}
		}
	}
	actual, _ := fieldCache.LoadOrStore(field, cf)
	return actual.(*compiledField), nil
}

func populateCompiledField(cf *compiledField, field protoreflect.FieldDescriptor, raw *wirepb.Field) error {
	formats, err := loadFileFormats(field.ParentFile())
	if err != nil {
		return err
	}
	cf.hasRule = true
	if raw.GetFormat() != "" {
		f, ok := formats[raw.GetFormat()]
		if !ok {
			return newError("%s: no format %s", field.FullName(), raw.GetFormat())
		}
		cf.format = f
	}
	if raw.GetKeyFormat() != "" {
		f, ok := formats[raw.GetKeyFormat()]
		if !ok {
			return newError("%s: no format %s", field.FullName(), raw.GetKeyFormat())
		}
		cf.keyFormat = f
	}
	cf.bounds = makeBounds(raw.GetAllowed(), raw.Minimum, raw.Maximum)
	cf.open = raw.GetOpen()
	cf.maxItems = int(raw.GetMaxItems())
	cf.unique = raw.GetUnique()
	cf.requiredKeys = raw.GetRequiredKeys()
	cf.keepOrder = raw.GetKeepOrder()
	cf.otherwise = raw.GetOtherwise()
	cf.nonNull = raw.GetNonNull()
	cf.writeEmpty = raw.GetWriteEmpty()
	if raw.GetPresentWhen() != "" {
		parent, ok := field.Parent().(protoreflect.MessageDescriptor)
		if !ok {
			return newError("%s: present_when has no message parent", field.FullName())
		}
		target := parent.Fields().ByName(protoreflect.Name(raw.GetPresentWhen()))
		if target == nil {
			return newError("%s: present_when references unknown field %s", field.FullName(), raw.GetPresentWhen())
		}
		cf.presentWhen = target
	}
	for _, c := range raw.GetCases() {
		when := make(map[string]bool, len(c.GetWhen()))
		for _, w := range c.GetWhen() {
			when[w] = true
		}
		cc := compiledCase{when: when, presence: c.GetPresence()}
		if cr := c.GetRules(); cr != nil {
			cc.bounds = makeBounds(cr.GetAllowed(), cr.Minimum, cr.Maximum)
			cc.empty = cr.GetEmpty()
		}
		cf.cases = append(cf.cases, cc)
	}
	return nil
}

func loadMessage(desc protoreflect.MessageDescriptor) (*compiledMessage, error) {
	if cached, ok := messageCache.Load(desc); ok {
		return cached.(*compiledMessage), nil
	}
	fields := desc.Fields()
	cm := &compiledMessage{
		byNumber: make([]protoreflect.FieldDescriptor, fields.Len()),
		byName:   make(map[string]protoreflect.FieldDescriptor, fields.Len()),
	}
	for i := 0; i < fields.Len(); i++ {
		f := fields.Get(i)
		cm.byNumber[i] = f
		cm.byName[string(f.Name())] = f
	}
	sort.Slice(cm.byNumber, func(i, j int) bool {
		return cm.byNumber[i].Number() < cm.byNumber[j].Number()
	})
	if opts := desc.Options(); opts != nil && proto.HasExtension(opts, wirepb.E_Message) {
		raw, _ := proto.GetExtension(opts, wirepb.E_Message).(*wirepb.Message)
		if raw != nil {
			if err := populateMessageRules(cm, desc, raw); err != nil {
				return nil, err
			}
		}
	}
	actual, _ := messageCache.LoadOrStore(desc, cm)
	return actual.(*compiledMessage), nil
}

func populateMessageRules(cm *compiledMessage, desc protoreflect.MessageDescriptor, raw *wirepb.Message) error {
	if raw.GetDiscriminator() != "" {
		cm.discriminator = cm.byName[raw.GetDiscriminator()]
	}
	if len(raw.GetAnyMatch()) == 0 {
		return nil
	}
	formats, err := loadFileFormats(desc.ParentFile())
	if err != nil {
		return err
	}
	for _, group := range raw.GetAnyMatch() {
		f, ok := formats[group.GetFormat()]
		if !ok {
			return newError("%s: no format %s", desc.FullName(), group.GetFormat())
		}
		var groupFields []protoreflect.FieldDescriptor
		for _, name := range group.GetFields() {
			fd := cm.byName[name]
			if fd == nil {
				return newError("%s: any_match references unknown field %s", desc.FullName(), name)
			}
			groupFields = append(groupFields, fd)
		}
		cm.anyMatch = append(cm.anyMatch, compiledAnyMatch{
			fields: groupFields,
			format: f,
			rule:   strings.Join(group.GetFields(), ", ") + " matches " + group.GetFormat(),
		})
	}
	return nil
}

type ruleContext struct {
	lenient      bool
	unrecognized map[string]bool
}

func checkMessageRules(r protoreflect.Message, path string, ctx ruleContext) error {
	cm, err := loadMessage(r.Descriptor())
	if err != nil {
		return err
	}
	var variant string
	hasVariant := false
	if cm.discriminator != nil && cm.discriminator.Kind() == protoreflect.EnumKind {
		at := joinPath(path, string(cm.discriminator.Name()))
		if !ctx.unrecognized[at] {
			if name, ok := WireName(cm.discriminator.Enum(), r.Get(cm.discriminator).Enum()); ok {
				variant = name
				hasVariant = true
			}
		}
	}
	for _, field := range cm.byNumber {
		args := fieldCheckArgs{
			r:          r,
			field:      field,
			at:         joinPath(path, string(field.Name())),
			variant:    variant,
			hasVariant: hasVariant,
			ctx:        ctx,
		}
		if err := checkFieldWithArgs(args); err != nil {
			return err
		}
	}
	for _, group := range cm.anyMatch {
		matched := false
		for _, fd := range group.fields {
			if (!fd.HasPresence() || r.Has(fd)) && matchFormat(group.format, r.Get(fd).String()) {
				matched = true
				break
			}
		}
		if !matched {
			return newError("%s: no value of %s", nonEmptyPath(path), group.rule)
		}
	}
	return nil
}

type fieldCheckArgs struct {
	r          protoreflect.Message
	field      protoreflect.FieldDescriptor
	at         string
	variant    string
	hasVariant bool
	ctx        ruleContext
}

func checkFieldWithArgs(args fieldCheckArgs) error {
	cf, err := loadField(args.field)
	if err != nil {
		return err
	}
	var active *compiledCase
	if args.hasVariant {
		for i := range cf.cases {
			if cf.cases[i].when[args.variant] {
				active = &cf.cases[i]
				break
			}
		}
	}
	has := fieldHasValue(args.r, args.field, cf, args.at, args.ctx)
	if err := checkPresenceViolation(args, cf, active, has); err != nil {
		return err
	}
	if !has {
		return nil
	}
	scope := valueScope{rules: cf, active: active, variant: args.variant, ctx: args.ctx}
	if args.field.IsMap() {
		return checkMapRules(args.field, args.r.Get(args.field).Map(), args.at, scope)
	}
	if args.field.IsList() {
		return checkListRules(args.field, args.r.Get(args.field).List(), args.at, scope)
	}
	return checkSingleValueRules(args.field, args.r.Get(args.field), args.at, scope)
}

func fieldHasValue(
	r protoreflect.Message,
	field protoreflect.FieldDescriptor,
	cf *compiledField,
	at string,
	ctx ruleContext,
) bool {
	if field.IsList() || field.IsMap() {
		return true
	}
	switch field.Kind() {
	case protoreflect.EnumKind:
		return r.Get(field).Enum() != 0 || ctx.unrecognized[at]
	case protoreflect.MessageKind:
		return r.Has(field)
	default:
		return r.Has(field) || (!field.HasPresence() && cf.required)
	}
}

func checkPresenceViolation(args fieldCheckArgs, cf *compiledField, active *compiledCase, has bool) error {
	presence := wirepb.Presence_PRESENCE_UNSPECIFIED
	if args.hasVariant {
		if active != nil {
			presence = active.presence
		} else {
			presence = cf.otherwise
		}
	}
	if cf.nonNull && !has {
		return newError("%s: required", args.at)
	}
	if presence == wirepb.Presence_PRESENCE_REQUIRED && !has {
		return newError("%s: required when the discriminator is %s", args.at, args.variant)
	}
	if presence == wirepb.Presence_PRESENCE_ABSENT && has {
		return newError("%s: not allowed when the discriminator is %s", args.at, args.variant)
	}
	if cf.presentWhen != nil && !has && args.r.Get(cf.presentWhen).Bool() {
		return newError("%s: required when %s is true", args.at, cf.presentWhen.Name())
	}
	return nil
}

type valueScope struct {
	rules   *compiledField
	active  *compiledCase
	variant string
	ctx     ruleContext
}

func checkListRules(field protoreflect.FieldDescriptor, list protoreflect.List, at string, scope valueScope) error {
	if scope.rules.maxItems > 0 && list.Len() > scope.rules.maxItems {
		return newError("%s: more than %d items", at, scope.rules.maxItems)
	}
	if scope.active != nil && scope.active.empty && list.Len() > 0 {
		return newError("%s: not empty when the discriminator is %s", at, scope.variant)
	}
	var seen map[any]bool
	if scope.rules.unique {
		seen = make(map[any]bool, list.Len())
	}
	wireIdx := 0
	for i := 0; i < list.Len(); i++ {
		for scope.ctx.unrecognized[fmt.Sprintf("%s[%d]", at, wireIdx)] {
			wireIdx++
		}
		itemAt := fmt.Sprintf("%s[%d]", at, wireIdx)
		wireIdx++
		val := list.Get(i)
		if seen != nil {
			key := uniqueComparableKey(field.Kind(), val)
			if seen[key] {
				return newError("%s: items are not unique", at)
			}
			seen[key] = true
		}
		if err := checkSingleValueRules(field, val, itemAt, scope); err != nil {
			return err
		}
	}
	return nil
}

func uniqueComparableKey(kind protoreflect.Kind, val protoreflect.Value) any {
	if kind == protoreflect.DoubleKind && val.Float() == 0 {
		return float64(0)
	}
	return val.Interface()
}

func checkMapRules(field protoreflect.FieldDescriptor, m protoreflect.Map, at string, scope valueScope) error {
	if scope.rules.maxItems > 0 && m.Len() > scope.rules.maxItems {
		return newError("%s: more than %d entries", at, scope.rules.maxItems)
	}
	if scope.active != nil && scope.active.empty && m.Len() > 0 {
		return newError("%s: not empty when the discriminator is %s", at, scope.variant)
	}
	for _, reqKey := range scope.rules.requiredKeys {
		if !m.Has(protoreflect.ValueOfString(reqKey).MapKey()) {
			return newError("%s: lacks a required key", at)
		}
	}
	keys := sortedCanonicalMapKeys(m)
	entryAt := at + "{}"
	valField := field.MapValue()
	valRules := *scope.rules
	valRules.format = nil
	valRules.bounds.allowed = nil
	valScope := valueScope{rules: &valRules, active: scope.active, variant: scope.variant, ctx: scope.ctx}
	for _, key := range keys {
		if scope.rules.keyFormat != nil && !matchFormat(scope.rules.keyFormat, key) {
			return newError("%s: a key does not match %s", entryAt, scope.rules.keyFormat.name)
		}
		val := m.Get(protoreflect.ValueOfString(key).MapKey())
		if valField.Kind() == protoreflect.MessageKind {
			if err := checkMessageRules(val.Message(), entryAt, scope.ctx); err != nil {
				return err
			}
		} else if isNumericKind(valField.Kind()) {
			if err := checkNumberBounds(numericValue(valField.Kind(), val), entryAt, valScope); err != nil {
				return err
			}
		}
	}
	return nil
}

func checkSingleValueRules(field protoreflect.FieldDescriptor, val protoreflect.Value, at string, scope valueScope) error {
	switch field.Kind() {
	case protoreflect.MessageKind:
		if isWellKnown(field.Message()) {
			return nil
		}
		return checkMessageRules(val.Message(), at, scope.ctx)
	case protoreflect.EnumKind:
		if scope.ctx.unrecognized[at] {
			return nil
		}
		name, ok := WireName(field.Enum(), val.Enum())
		if !ok {
			return nil
		}
		return checkAllowed(name, at, scope)
	case protoreflect.StringKind:
		s := val.String()
		if scope.rules.format != nil && !matchFormat(scope.rules.format, s) {
			return newError("%s: does not match %s", at, scope.rules.format.name)
		}
		return checkAllowed(s, at, scope)
	default:
		if isNumericKind(field.Kind()) {
			return checkNumberBounds(numericValue(field.Kind(), val), at, scope)
		}
		return nil
	}
}

func checkAllowed(value, at string, scope valueScope) error {
	if scope.ctx.lenient && scope.rules.open {
		return nil
	}
	if scope.rules.bounds.allowed != nil && !scope.rules.bounds.allowed[value] {
		return newError("%s: not an allowed value", at)
	}
	if scope.active != nil && scope.active.bounds.allowed != nil && !scope.active.bounds.allowed[value] {
		return newError("%s: not an allowed value", at)
	}
	return nil
}

func checkNumberBounds(num float64, at string, scope valueScope) error {
	if math.IsNaN(num) || math.IsInf(num, 0) {
		return newError("%s: not a finite number", at)
	}
	if err := checkOneBound(num, at, scope.rules.bounds); err != nil {
		return err
	}
	if scope.active != nil {
		return checkOneBound(num, at, scope.active.bounds)
	}
	return nil
}

func checkOneBound(num float64, at string, b compiledBounds) error {
	if b.hasMin && num < b.minVal {
		return newError("%s: below the minimum", at)
	}
	if b.hasMax && num > b.maxVal {
		return newError("%s: above the maximum", at)
	}
	return nil
}

func isNumericKind(kind protoreflect.Kind) bool {
	switch kind {
	case protoreflect.Int32Kind, protoreflect.Sint32Kind, protoreflect.Sfixed32Kind,
		protoreflect.Uint32Kind, protoreflect.Fixed32Kind, protoreflect.DoubleKind:
		return true
	default:
		return false
	}
}

func numericValue(kind protoreflect.Kind, val protoreflect.Value) float64 {
	switch kind {
	case protoreflect.Int32Kind, protoreflect.Sint32Kind, protoreflect.Sfixed32Kind:
		return float64(val.Int())
	case protoreflect.Uint32Kind, protoreflect.Fixed32Kind:
		return float64(val.Uint())
	case protoreflect.DoubleKind:
		return val.Float()
	default:
		return 0
	}
}
