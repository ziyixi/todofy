import type { Catalog } from './api';

type Project = Catalog['projects'][number];

/** The archived project that keeps a project and its tasks out of sight: itself, or the nearest one above it. */
export function archivedBy(projects: readonly Project[], id: string): Project | undefined {
  const byId = new Map(projects.map((project) => [project.id, project]));
  let project = byId.get(id);
  // The walk ends even if two devices put two projects under each other.
  for (let steps = projects.length; project && !project.archived && steps > 0; steps--)
    project = byId.get(project.parentId);
  return project?.archived ? project : undefined;
}

/** The projects that take tasks: neither archived nor under an archived one. */
export function activeProjects(projects: readonly Project[]): Project[] {
  return projects.filter((project) => !archivedBy(projects, project.id));
}

/** What archiving or unarchiving a project says: its name and the subprojects that go or come back with it. */
export function archiveNotice(projects: readonly Project[], project: Project): string {
  const archived = !project.archived;
  const after = projects.map((item) => (item.id === project.id ? { ...item, archived } : item));
  const still = archivedBy(after, project.id);
  if (!archived && still) return `${project.title} unarchived, but ${still.title} is still archived`;
  const others = projects.filter(
    (item) => item.id !== project.id && Boolean(archivedBy(projects, item.id)) !== Boolean(archivedBy(after, item.id)),
  ).length;
  const also = others ? ` and ${others} ${others === 1 ? 'subproject' : 'subprojects'}` : '';
  return `${project.title}${also} ${archived ? 'archived' : 'unarchived'}`;
}
