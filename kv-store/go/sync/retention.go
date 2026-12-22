// Package sync implements create-only deduplicated backups (`kv-backup-v1`), rolling Dropbox cleanup manifests
// (`storage-cleanup-v1`), and empty-disk restore over StorageObjects.
package sync

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"time"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

const (
	KeepBases               = 7
	CleanupGraceSeconds     = 2 * 86_400
	UnreferencedLedger      = ".cleanup-unreferenced.json"
	KvCleanupNamespace      = "kv-copies"
	CleanupManifestFormat   = "storage-cleanup-v1"
	CleanupMaxEntries       = 1000
	CleanupMaxEntryBytes    = 100 * 1_000_000_000
	CleanupMaxManifestBytes = 240 * 1024
	MaxManifestBytes        = 16 * 1024 * 1024
)

var (
	baseManifestPattern  = regexp.MustCompile(`\Amanifests/\d{4}-\d{2}-\d{2}T\d{6}Z-base\.json\z`)
	deltaManifestPattern = regexp.MustCompile(`\Amanifests/\d{4}-\d{2}-\d{2}T\d{6}Z-delta\.json\z`)
	objectKeyPattern     = regexp.MustCompile(`\Aobjects/[0-9a-f]{64}\z`)
	manifestStampPattern = regexp.MustCompile(`\Amanifests/(\d{4}-\d{2}-\d{2}T\d{6}Z)-`)
	sha256Pattern        = regexp.MustCompile(`\A[0-9a-f]{64}\z`)
)

// DeltaRef pairs a delta manifest key with its optional parent base manifest key.
type DeltaRef struct {
	Key          string
	BaseManifest string
}

// RetentionInput configures one PlanKvRetention calculation.
type RetentionInput struct {
	CompleteBases        []string
	IncompleteBases      []string
	Deltas               []DeltaRef
	AllObjectKeys        []string
	ReferencedByManifest map[string][]string
	Keep                 int
	Pinned               string
}

// RetentionPlan holds the manifests and CAS objects eligible for rolling retirement.
type RetentionPlan struct {
	KeptBases        map[string]bool
	DeleteBases      []string
	DeleteIncomplete []string
	DeleteDeltas     []string
	DeleteObjects    []string
}

// PlanKvRetention computes expired manifests and unreferenced CAS objects while keeping `Keep` newest bases and `Pinned`.
func PlanKvRetention(in RetentionInput) RetentionPlan {
	keep := max(0, in.Keep)
	sortedBases, baseSet := uniqueDescendingBases(in.CompleteBases)
	newestBase := ""
	if len(sortedBases) > 0 {
		newestBase = sortedBases[0]
	}
	keptBases := selectKeptBases(sortedBases, baseSet, keep, in.Pinned)
	deleteBases := unkeptOlderBases(sortedBases, keptBases, newestBase)
	deleteIncomplete := olderIncompleteBases(in.IncompleteBases, in.Pinned, newestBase)
	keptManifests, deleteDeltas := partitionDeltas(in.Deltas, keptBases, newestBase)
	deleteObjects := unreferencedObjects(keptManifests, in.ReferencedByManifest, in.AllObjectKeys, newestBase)
	return RetentionPlan{
		KeptBases:        keptBases,
		DeleteBases:      deleteBases,
		DeleteIncomplete: deleteIncomplete,
		DeleteDeltas:     deleteDeltas,
		DeleteObjects:    deleteObjects,
	}
}

func uniqueDescendingBases(completeBases []string) ([]string, map[string]bool) {
	baseSet := make(map[string]bool, len(completeBases))
	sortedBases := make([]string, 0, len(completeBases))
	for _, k := range completeBases {
		if !baseSet[k] {
			baseSet[k] = true
			sortedBases = append(sortedBases, k)
		}
	}
	sort.Slice(sortedBases, func(i, j int) bool { return sortedBases[i] > sortedBases[j] })
	return sortedBases, baseSet
}

func selectKeptBases(sortedBases []string, baseSet map[string]bool, keep int, pinned string) map[string]bool {
	kept := make(map[string]bool, min(keep, len(sortedBases))+1)
	for i := 0; i < len(sortedBases) && i < keep; i++ {
		kept[sortedBases[i]] = true
	}
	if pinned != "" && baseSet[pinned] {
		kept[pinned] = true
	}
	return kept
}

func unkeptOlderBases(sortedBases []string, keptBases map[string]bool, newestBase string) []string {
	var out []string
	for _, k := range sortedBases {
		if !keptBases[k] && newestBase != "" && k < newestBase {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}

func olderIncompleteBases(incompleteBases []string, pinned, newestBase string) []string {
	seen := make(map[string]bool, len(incompleteBases))
	var out []string
	for _, k := range incompleteBases {
		if seen[k] {
			continue
		}
		seen[k] = true
		if k != pinned && newestBase != "" && k < newestBase {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}

func partitionDeltas(deltas []DeltaRef, keptBases map[string]bool, newestBase string) (map[string]bool, []string) {
	oldestKept := ""
	for k := range keptBases {
		if oldestKept == "" || k < oldestKept {
			oldestKept = k
		}
	}
	keptManifests := make(map[string]bool, len(keptBases)+len(deltas))
	for k := range keptBases {
		keptManifests[k] = true
	}
	delSet := make(map[string]bool)
	for _, d := range deltas {
		keepByBase := d.BaseManifest != "" && keptBases[d.BaseManifest]
		keepByOrder := oldestKept == "" || d.Key >= oldestKept
		if keepByBase || keepByOrder {
			keptManifests[d.Key] = true
		} else if newestBase != "" && d.Key < newestBase {
			delSet[d.Key] = true
		}
	}
	return keptManifests, sortedKeys(delSet)
}

func unreferencedObjects(
	keptManifests map[string]bool,
	referencedByManifest map[string][]string,
	allObjectKeys []string,
	newestBase string,
) []string {
	if newestBase == "" {
		return nil
	}
	referenced := make(map[string]bool)
	for mKey := range keptManifests {
		refs, ok := referencedByManifest[mKey]
		if !ok || refs == nil {
			return nil
		}
		for _, objKey := range refs {
			referenced[objKey] = true
		}
	}
	seen := make(map[string]bool, len(allObjectKeys))
	var out []string
	for _, k := range allObjectKeys {
		if !seen[k] && !referenced[k] {
			seen[k] = true
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}

func sortedKeys(m map[string]bool) []string {
	if len(m) == 0 {
		return nil
	}
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// ManifestOldEnough reports whether a manifest key's UTC timestamp is at least graceSec before nowSec.
func ManifestOldEnough(key string, nowSec, graceSec float64) bool {
	if graceSec <= 0 {
		graceSec = CleanupGraceSeconds
	}
	m := manifestStampPattern.FindStringSubmatch(key)
	if len(m) != 2 {
		return false
	}
	parsed, err := time.Parse("2006-01-02T150405Z", m[1])
	if err != nil {
		return false
	}
	return nowSec-float64(parsed.Unix()) >= graceSec
}

// UnreferencedLongEnough returns keys unreferenced for at least graceSec and the refreshed unreferenced ledger.
func UnreferencedLongEnough(
	unreferenced []string,
	firstSeen map[string]float64,
	nowSec, graceSec float64,
) ([]string, map[string]float64) {
	if graceSec <= 0 {
		graceSec = CleanupGraceSeconds
	}
	ledger := make(map[string]float64, len(unreferenced))
	for _, k := range unreferenced {
		seen := nowSec
		if prev, ok := firstSeen[k]; ok && prev < seen {
			seen = prev
		}
		ledger[k] = seen
	}
	var ready []string
	for k, seen := range ledger {
		if nowSec-seen >= graceSec {
			ready = append(ready, k)
		}
	}
	sort.Strings(ready)
	return ready, ledger
}

func readLedger(path string) map[string]float64 {
	raw, err := os.ReadFile(path)
	if err != nil {
		return map[string]float64{}
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil || doc == nil {
		return map[string]float64{}
	}
	out := make(map[string]float64, len(doc))
	for k, v := range doc {
		if !objectKeyPattern.MatchString(k) {
			continue
		}
		if num, ok := v.(float64); ok && !math.IsNaN(num) && !math.IsInf(num, 0) {
			out[k] = num
		}
	}
	return out
}

func writeLedger(path string, ledger map[string]float64) error {
	keys := make([]string, 0, len(ledger))
	for k := range ledger {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var buf bytes.Buffer
	buf.WriteByte('{')
	for i, k := range keys {
		if i > 0 {
			buf.WriteByte(',')
		}
		kb, _ := json.Marshal(k)
		vb, _ := json.Marshal(ledger[k])
		buf.Write(kb)
		buf.WriteByte(':')
		buf.Write(vb)
	}
	buf.WriteByte('}')

	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-ledger-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(buf.Bytes()); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

type parsedRemoteManifest struct {
	kind         string
	baseManifest string
	objectKeys   []string
}

func parseRemoteManifest(raw []byte) *parsedRemoteManifest {
	var doc map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&doc); err != nil || doc == nil {
		return nil
	}
	if f, _ := doc["format"].(string); f != KvManifestFormat {
		return nil
	}
	kind, _ := doc["kind"].(string)
	if kind != "base" && kind != "delta" {
		return nil
	}
	baseManifest := ""
	if rawBase, exists := doc["base_manifest"]; exists && rawBase != nil {
		s, ok := rawBase.(string)
		if !ok || !baseManifestPattern.MatchString(s) {
			return nil
		}
		baseManifest = s
	}
	rawObjs, ok := doc["objects"].([]any)
	if !ok {
		return nil
	}
	keys := make([]string, 0, len(rawObjs))
	for _, entry := range rawObjs {
		m, ok := entry.(map[string]any)
		if !ok {
			return nil
		}
		k, ok1 := m["key"].(string)
		sha, ok2 := m["sha256"].(string)
		sizeNum, ok3 := m["bytes"].(json.Number)
		if !ok1 || !ok2 || !ok3 || !sha256Pattern.MatchString(sha) || k != "objects/"+sha {
			return nil
		}
		sz, err := sizeNum.Int64()
		if err != nil || sz < 0 {
			return nil
		}
		keys = append(keys, k)
	}
	return &parsedRemoteManifest{kind: kind, baseManifest: baseManifest, objectKeys: keys}
}

func cleanupManifestID(nowSec float64) string {
	secs := int64(math.Floor(nowSec))
	stamp := time.Unix(secs, 0).UTC().Format("20060102t150405z")
	millis := int(math.Round((nowSec-float64(secs))*1000)) % 1000
	if millis != 0 {
		return fmt.Sprintf("kv-rolling-%s-%03d", stamp, millis)
	}
	return fmt.Sprintf("kv-rolling-%s", stamp)
}

func boundedCleanupPayload(
	manifestID, createdAt string,
	roots []gojobkit.CleanupRoot,
	candidates []gojobkit.ObjectMeta,
) ([]byte, int) {
	emptyDoc := gojobkit.CleanupManifest{
		Format:     CleanupManifestFormat,
		ManifestID: manifestID,
		Namespace:  KvCleanupNamespace,
		CreatedAt:  createdAt,
		Roots:      roots,
		Entries:    []gojobkit.ObjectMeta{},
	}
	usedJSON := len(marshalCompact(emptyDoc))
	entries := make([]gojobkit.ObjectMeta, 0)
	var totalBytes int64
	for _, meta := range candidates {
		if len(entries) >= CleanupMaxEntries {
			break
		}
		if totalBytes+meta.SizeBytes > CleanupMaxEntryBytes {
			break
		}
		added := len(marshalCompact(meta))
		if len(entries) > 0 {
			added++
		}
		if usedJSON+added > CleanupMaxManifestBytes {
			break
		}
		entries = append(entries, meta)
		usedJSON += added
		totalBytes += meta.SizeBytes
	}
	if len(entries) == 0 {
		return nil, 0
	}
	emptyDoc.Entries = entries
	return marshalCompact(emptyDoc), len(entries)
}

func marshalCompact(v any) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

type cleanupResult struct {
	Manifest *string `json:"manifest"`
	Entries  int     `json:"entries"`
	Skipped  string  `json:"skipped"`
}

func emitDropboxCleanupLocked(storage *gojobkit.StorageObjects, ts float64, dataDir string) (cleanupResult, error) {
	manifestItems, err := storage.ListObjects("manifests/")
	if err != nil {
		return cleanupResult{}, err
	}
	pinned := storage.ProvenBackup
	manifestByKey := make(map[string]gojobkit.ObjectMeta, len(manifestItems))
	manifestKeys := make([]string, 0, len(manifestItems))
	for _, item := range manifestItems {
		if _, exists := manifestByKey[item.Key]; !exists {
			manifestKeys = append(manifestKeys, item.Key)
		}
		manifestByKey[item.Key] = item
	}
	sort.Strings(manifestKeys)

	var completeBases []string
	var incompleteBases []string
	var deltas []DeltaRef
	referenced := make(map[string][]string)

	for _, key := range manifestKeys {
		meta := manifestByKey[key]
		isBase := baseManifestPattern.MatchString(key)
		isDelta := deltaManifestPattern.MatchString(key)
		if !isBase && !isDelta {
			continue
		}
		if meta.SizeBytes > MaxManifestBytes {
			incompleteBases = append(incompleteBases, key)
			continue
		}
		// A manifest that could not be read may well be complete: this run plans nothing, the next one tries again.
		raw, err := storage.Read(key, MaxManifestBytes)
		if err != nil {
			return cleanupResult{}, err
		}
		parsed := parseRemoteManifest(raw)
		if isBase {
			if parsed == nil || parsed.kind != "base" {
				incompleteBases = append(incompleteBases, key)
			} else {
				completeBases = append(completeBases, key)
				referenced[key] = parsed.objectKeys
			}
		} else if parsed == nil || parsed.kind != "delta" {
			incompleteBases = append(incompleteBases, key)
		} else {
			deltas = append(deltas, DeltaRef{Key: key, BaseManifest: parsed.baseManifest})
			referenced[key] = parsed.objectKeys
		}
	}
	if len(completeBases) == 0 {
		return cleanupResult{}, nil
	}

	rawObjects, err := storage.ListObjects("objects/")
	if err != nil {
		return cleanupResult{}, err
	}
	objectByKey := make(map[string]gojobkit.ObjectMeta, len(rawObjects))
	allObjectKeys := make([]string, 0, len(rawObjects))
	for _, item := range rawObjects {
		if !objectKeyPattern.MatchString(item.Key) {
			continue
		}
		objectByKey[item.Key] = item
		allObjectKeys = append(allObjectKeys, item.Key)
	}

	plan := PlanKvRetention(RetentionInput{
		CompleteBases:        completeBases,
		IncompleteBases:      incompleteBases,
		Deltas:               deltas,
		AllObjectKeys:        allObjectKeys,
		ReferencedByManifest: referenced,
		Keep:                 KeepBases,
		Pinned:               pinned,
	})

	return publishCleanupManifest(cleanupPublishInput{
		storage:       storage,
		ts:            ts,
		dataDir:       dataDir,
		completeBases: completeBases,
		pinned:        pinned,
		manifestByKey: manifestByKey,
		objectByKey:   objectByKey,
		plan:          plan,
	})
}

type cleanupPublishInput struct {
	storage       *gojobkit.StorageObjects
	ts            float64
	dataDir       string
	completeBases []string
	pinned        string
	manifestByKey map[string]gojobkit.ObjectMeta
	objectByKey   map[string]gojobkit.ObjectMeta
	plan          RetentionPlan
}

func publishCleanupManifest(in cleanupPublishInput) (cleanupResult, error) {
	newestBaseKey := in.completeBases[0]
	for _, k := range in.completeBases[1:] {
		if k > newestBaseKey {
			newestBaseKey = k
		}
	}
	newestMeta := in.manifestByKey[newestBaseKey]
	roots := []gojobkit.CleanupRoot{
		{Namespace: KvCleanupNamespace, Key: newestBaseKey, Revision: newestMeta.Revision},
	}
	if in.pinned != "" && in.pinned != newestBaseKey {
		if pinnedMeta, ok := in.manifestByKey[in.pinned]; ok {
			roots = append(roots, gojobkit.CleanupRoot{Namespace: KvCleanupNamespace, Key: in.pinned, Revision: pinnedMeta.Revision})
		}
	}
	rootKeys := make(map[string]bool, len(roots))
	for _, r := range roots {
		rootKeys[r.Key] = true
	}

	var incomplete []string
	for _, k := range in.plan.DeleteIncomplete {
		if ManifestOldEnough(k, in.ts, CleanupGraceSeconds) {
			incomplete = append(incomplete, k)
		}
	}
	ledgerPath := filepath.Join(in.dataDir, UnreferencedLedger)
	readyObjects, ledger := UnreferencedLongEnough(in.plan.DeleteObjects, readLedger(ledgerPath), in.ts, CleanupGraceSeconds)
	if err := writeLedger(ledgerPath, ledger); err != nil {
		return cleanupResult{}, err
	}

	candidates := make([]gojobkit.ObjectMeta, 0)
	for _, group := range [][]string{in.plan.DeleteBases, incomplete, in.plan.DeleteDeltas} {
		for _, k := range group {
			if !rootKeys[k] {
				if meta, ok := in.manifestByKey[k]; ok {
					candidates = append(candidates, meta)
				}
			}
		}
	}
	for _, k := range readyObjects {
		if !rootKeys[k] {
			if meta, ok := in.objectByKey[k]; ok {
				candidates = append(candidates, meta)
			}
		}
	}

	manifestID := cleanupManifestID(in.ts)
	payload, count := boundedCleanupPayload(manifestID, stampISO(in.ts), roots, candidates)
	if payload == nil {
		return cleanupResult{}, nil
	}
	cleanupKey := ".storage-cleanup/" + manifestID + ".json"
	if err := in.storage.PutAlone(cleanupKey, payload); err != nil {
		return cleanupResult{}, err
	}
	return cleanupResult{Manifest: &cleanupKey, Entries: count}, nil
}
