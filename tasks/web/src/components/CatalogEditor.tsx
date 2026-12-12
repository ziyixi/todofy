import { useState, type FormEvent } from 'react';
import { api, describeError, type Catalog, type CatalogItem, type CatalogKind } from '../api';
import { Dialog } from './Dialog';
import { ColorPicker } from './ColorPicker';

/** Focuses a field as it mounts, as autoFocus would, without the attribute. */
const focusOnMount = (node: HTMLElement | null) => node?.focus();

const names: Record<CatalogKind, string> = {
  project: 'project',
  section: 'section',
  label: 'label',
  filter: 'filter',
};
const deleteConsequences: Record<CatalogKind, string> = {
  project: 'Its tasks, sections and subprojects will also be deleted. Archive it to keep them.',
  section: 'All tasks in this section will also be deleted.',
  label: 'It will be removed from tasks; the tasks will stay.',
  filter: 'The saved view will be removed; tasks will stay.',
};
interface CatalogFields {
  title: string;
  color: string;
  favorite: boolean;
  archived: boolean;
  parentId: string;
  ownerProjectId: string;
  query: string;
}
type SetField = <K extends keyof CatalogFields>(key: K, value: CatalogFields[K]) => void;

/** The form's starting values: the item's own, or a new item's defaults (a section starts in the given project). */
function initialFields(item: CatalogItem | undefined, projectId: string): CatalogFields {
  return {
    title: item?.title || '',
    color: item && 'color' in item ? item.color || '#808080' : '#808080',
    favorite: item && 'favorite' in item ? item.favorite : false,
    archived: item && 'archived' in item ? item.archived : false,
    parentId: item && 'parentId' in item ? item.parentId : '',
    ownerProjectId: item && 'projectId' in item ? item.projectId : projectId,
    query: item && 'query' in item ? item.query : '',
  };
}

/** One create or update of the item, under the form's request ID; an update names the fields it writes. */
async function writeCatalogItem(
  kind: CatalogKind,
  item: CatalogItem | undefined,
  fields: CatalogFields,
  requestId: string,
) {
  const { color, favorite, archived, parentId, ownerProjectId, query } = fields;
  const base = { title: fields.title.trim(), name: item?.name, etag: item?.etag };
  switch (kind) {
    case 'project': {
      const project = { ...base, color, favorite, archived, parentId };
      if (item)
        await api.updateProject({
          etag: item.etag,
          requestId,
          project,
          updateMask: {
            paths: ['title', 'color', 'favorite', 'archived', 'parent_id'],
          },
        });
      else await api.createProject({ requestId, projectId: requestId, project });
      return;
    }
    case 'section': {
      const section = { ...base, projectId: ownerProjectId };
      if (item)
        await api.updateSection({
          etag: item.etag,
          requestId,
          section,
          updateMask: { paths: ['title', 'project_id'] },
        });
      else await api.createSection({ requestId, sectionId: requestId, section });
      return;
    }
    case 'label': {
      const label = { ...base, color, favorite };
      if (item)
        await api.updateLabel({
          etag: item.etag,
          requestId,
          label,
          updateMask: { paths: ['title', 'color', 'favorite'] },
        });
      else await api.createLabel({ requestId, labelId: requestId, label });
      return;
    }
    default: {
      const savedFilter = { ...base, query, favorite, color };
      if (item)
        await api.updateSavedFilter({
          etag: item.etag,
          requestId,
          savedFilter,
          updateMask: { paths: ['title', 'query', 'favorite', 'color'] },
        });
      else await api.createSavedFilter({ requestId, savedFilterId: requestId, savedFilter });
    }
  }
}

function deleteCatalogItem(kind: CatalogKind, input: { name: string; etag: string; requestId: string }) {
  if (kind === 'project') return api.deleteProject(input);
  if (kind === 'section') return api.deleteSection(input);
  if (kind === 'label') return api.deleteLabel(input);
  return api.deleteSavedFilter(input);
}

/** A project's parent (any other active project) and, once it exists, whether it is archived. */
function ProjectFields({
  item,
  catalog,
  fields,
  setField,
}: {
  item: CatalogItem | undefined;
  catalog: Catalog;
  fields: CatalogFields;
  setField: SetField;
}) {
  return (
    <>
      <label>
        Parent project
        <select value={fields.parentId} onChange={(event) => setField('parentId', event.target.value)}>
          <option value="">No parent</option>
          {catalog.projects
            .filter((project) => project.id !== item?.id && !project.archived)
            .map((project) => (
              <option key={project.id} value={project.id}>
                {project.title}
              </option>
            ))}
        </select>
      </label>
      {item && (
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={fields.archived}
            onChange={(event) => setField('archived', event.target.checked)}
          />
          Archived
        </label>
      )}
    </>
  );
}

/** The project a section belongs to. */
function SectionProject({
  catalog,
  fields,
  setField,
}: {
  catalog: Catalog;
  fields: CatalogFields;
  setField: SetField;
}) {
  return (
    <label>
      Project
      <select
        required
        value={fields.ownerProjectId}
        onChange={(event) => setField('ownerProjectId', event.target.value)}
      >
        <option value="" disabled>
          Select project
        </option>
        {catalog.projects
          .filter((project) => !project.archived)
          .map((project) => (
            <option key={project.id} value={project.id}>
              {project.title}
            </option>
          ))}
      </select>
    </label>
  );
}

/** A saved filter's query and how to write one. */
function FilterQuery({ fields, setField }: { fields: CatalogFields; setField: SetField }) {
  return (
    <>
      <label>
        Query
        <textarea
          required
          value={fields.query}
          onChange={(event) => setField('query', event.target.value)}
          rows={3}
          placeholder="@waiting & !@blocked"
        />
      </label>
      <p className="field-hint">
        Use labels (@), projects (#), priority, dates and &amp;, |, !. Commas separate groups.
      </p>
    </>
  );
}

/** Asks before deleting, and says what else goes with the item. */
function CatalogDeleteConfirm({
  kind,
  busy,
  onKeep,
  onRemove,
}: {
  kind: CatalogKind;
  busy: boolean;
  onKeep: () => void;
  onRemove: () => void;
}) {
  return (
    <div className="delete-confirm">
      <p>
        Delete this {names[kind]}? {deleteConsequences[kind]}
      </p>
      <button className="secondary-button" type="button" onClick={onKeep}>
        Keep
      </button>
      <button className="danger-button" type="button" disabled={busy} onClick={onRemove}>
        Delete {names[kind]}
      </button>
    </div>
  );
}

// feature: catalog.edit
// feature: catalog.delete
export function CatalogEditor({
  kind,
  item,
  catalog,
  projectId = '',
  onClose,
  onSaved,
}: {
  kind: CatalogKind;
  item?: CatalogItem;
  catalog: Catalog;
  projectId?: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [fields, setFields] = useState(() => initialFields(item, projectId));
  const setField: SetField = (key, value) => setFields((current) => ({ ...current, [key]: value }));
  const [busy, setBusy] = useState(false);
  const [requestId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  async function run(write: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await write();
      await onSaved();
      onClose();
    } catch (reason) {
      setError(describeError(reason));
    } finally {
      setBusy(false);
    }
  }
  function save(event: FormEvent) {
    event.preventDefault();
    void run(() => writeCatalogItem(kind, item, fields, requestId));
  }
  function remove() {
    if (!item) return;
    const input = { name: item.name, etag: item.etag, requestId: crypto.randomUUID() };
    void run(() => deleteCatalogItem(kind, input));
  }
  return (
    <Dialog title={`${item ? 'Edit' : 'Add'} ${names[kind]}`} onClose={onClose} className="catalog-dialog">
      <form onSubmit={save} className="catalog-form">
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
        <label>
          Name
          <input
            ref={focusOnMount}
            data-autofocus
            required
            maxLength={100}
            value={fields.title}
            onChange={(event) => setField('title', event.target.value)}
          />
        </label>
        {kind !== 'section' && (
          <ColorPicker value={fields.color} onChange={(color) => setField('color', color)} disabled={busy} />
        )}
        {kind === 'project' && <ProjectFields item={item} catalog={catalog} fields={fields} setField={setField} />}
        {kind === 'section' && <SectionProject catalog={catalog} fields={fields} setField={setField} />}
        {kind === 'filter' && <FilterQuery fields={fields} setField={setField} />}
        {kind !== 'section' && (
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={fields.favorite}
              onChange={(event) => setField('favorite', event.target.checked)}
            />
            Add to favorites
          </label>
        )}
        <footer className="dialog-footer">
          {item && (
            <button type="button" className="text-button danger" onClick={() => setConfirmDelete(true)}>
              Delete
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="secondary-button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary-button" disabled={busy || !fields.title.trim()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </footer>
        {confirmDelete && (
          <CatalogDeleteConfirm kind={kind} busy={busy} onKeep={() => setConfirmDelete(false)} onRemove={remove} />
        )}
      </form>
    </Dialog>
  );
}
