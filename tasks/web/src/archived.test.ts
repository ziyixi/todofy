import { expect, it } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { ProjectSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { activeProjects, archivedBy, archiveNotice } from './archived';

const project = (id: string, parentId = '', archived = false) =>
  create(ProjectSchema, { id, title: id, parentId, archived });
const ids = (projects: { id: string }[]) => projects.map((item) => item.id);

it('counts a project under an archived one as archived with it', () => {
  const projects = [
    project('home'),
    project('trips', '', true),
    project('island', 'trips'),
    project('ferry', 'island'),
  ];
  expect(archivedBy(projects, 'home')).toBeUndefined();
  expect(archivedBy(projects, 'gone')).toBeUndefined();
  for (const id of ['trips', 'island', 'ferry']) expect(archivedBy(projects, id)?.id).toBe('trips');
  expect(ids(activeProjects(projects))).toEqual(['home']);
});

it('ends on projects that stand under each other', () => {
  const projects = [project('a', 'b'), project('b', 'a')];
  expect(ids(activeProjects(projects))).toEqual(['a', 'b']);
});

it('says which subprojects go or come back with a project', () => {
  const trips = project('trips');
  const all = [trips, project('island', 'trips'), project('ferry', 'island'), project('old', 'trips', true)];
  expect(archiveNotice(all, trips)).toBe('trips and 2 subprojects archived');
  const gone = all.map((item) => (item === trips ? project('trips', '', true) : item));
  expect(archiveNotice(gone, gone[0]!)).toBe('trips and 2 subprojects unarchived');
  expect(archiveNotice(gone, gone[3]!)).toBe('old unarchived, but trips is still archived');
  expect(archiveNotice([trips], trips)).toBe('trips archived');
});
