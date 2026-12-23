import {
  Archive,
  Bell,
  CalendarDays,
  CalendarRange,
  ChartLine,
  ChevronDown,
  ChevronRight,
  Grid3x2,
  Hash,
  Inbox,
  LayoutGrid,
  ListFilter,
  Mail,
  Plus,
  Search,
  Tag,
  Target,
  Timer,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { mountAppSwitcher } from '@ziyixi/ui-shell';
import type { Catalog, CatalogItem, CatalogKind } from '../api';
import { activeProjects } from '../archived';
import { CatalogMenu } from './CatalogMenu';
import { routeHref, type Route } from '../routes';
import type { CatalogDrag } from '../task-drag';
import { CatalogDropZones, useCatalogDrag } from './CatalogDrag';
import { TaskCategoryLink } from './TaskDrag';
import './sidebar.css';

/** The shared app switcher in the logo's place: Tasks' chip and name, one click to every owner app. */
function Brand() {
  const slot = useRef<HTMLSpanElement>(null);
  useEffect(() => (slot.current ? mountAppSwitcher(slot.current, { current: 'tasks' }) : undefined), []);
  return <span ref={slot} className="brand" />;
}

const navigationGroups = [
  {
    title: 'Tasks',
    items: [
      { page: 'inbox', title: 'Inbox', icon: Inbox },
      { page: 'today', title: 'Today', icon: CalendarDays },
      { page: 'upcoming', title: 'Upcoming', icon: CalendarRange },
      { page: 'mail', title: 'Mail', icon: Mail },
    ],
  },
  {
    title: 'Planning',
    items: [
      { page: 'goals', title: 'Goals', icon: Target },
      { page: 'plan', title: 'Plan', icon: Grid3x2 },
      { page: 'focus', title: 'Focus', icon: Timer },
      { page: 'gtd', title: 'GTD', icon: ChartLine },
    ],
  },
] as const;

type Project = Catalog['projects'][number];

function isActive(route: Route, page: Route['page'], id = '') {
  return route.page === page && (['goals', 'gtd', 'focus'].includes(page) || route.id === id);
}

/** Whether My projects is open and which project branches are expanded, remembered in browser storage. */
function useProjectsOpen(catalog: Catalog) {
  const [projectsOpen, setProjectsOpen] = useState(() => {
    try {
      return localStorage.getItem('tasks.projects-open') !== 'false';
    } catch {
      return true;
    }
  });
  const [expandedProjects, setExpandedProjects] = useState<Set<string> | null>(() => {
    try {
      const stored = localStorage.getItem('tasks.expanded-projects');
      if (stored === null) return null;
      const saved: unknown = JSON.parse(stored);
      return new Set(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []);
    } catch {
      return null;
    }
  });
  function toggleProjects() {
    const next = !projectsOpen;
    setProjectsOpen(next);
    try {
      localStorage.setItem('tasks.projects-open', String(next));
    } catch {
      // The current window still collapses when browser storage is disabled.
    }
  }
  function toggleProject(id: string) {
    const next = new Set(expandedProjects ?? catalog.projects.map((project) => project.id));
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setExpandedProjects(next);
    try {
      localStorage.setItem('tasks.expanded-projects', JSON.stringify([...next]));
    } catch {
      // Project branches still work when browser storage is disabled.
    }
  }
  return { projectsOpen, toggleProjects, expandedProjects, toggleProject };
}

/** A category's open task count, when it has any. */
function CategoryCount({ catalog, view, id = '' }: { catalog: Catalog; view: string; id?: string }) {
  const count = catalog.taskCounts?.find((item) => item.view === view && item.id === id)?.count;
  return count === undefined || count === 0 ? null : (
    <span className="category-count" aria-hidden="true" title={`${count} open tasks`}>
      {count}
    </span>
  );
}

/** Favourite projects, filters and labels, in that order. */
function favoriteItems(catalog: Catalog) {
  return [
    ...activeProjects(catalog.projects)
      .filter((project) => project.favorite && !project.inbox)
      .map((project) => ({
        page: 'project' as const,
        id: project.id,
        title: project.title,
        item: project,
        color: project.color,
        icon: Hash,
      })),
    ...catalog.filters
      .filter((filter) => filter.favorite)
      .map((filter) => ({
        page: 'filter' as const,
        id: filter.id,
        title: filter.title,
        item: filter,
        color: filter.color,
        icon: ListFilter,
      })),
    ...catalog.labels
      .filter((label) => label.favorite)
      .map((label) => ({
        page: 'label' as const,
        id: label.id,
        title: label.title,
        item: label,
        color: label.color,
        icon: Tag,
      })),
  ];
}

interface CatalogHandlers {
  onEditCatalog: (kind: CatalogKind, item?: CatalogItem) => void;
  onArchive: (project: Project) => Promise<void>;
  onCatalogSaved: () => Promise<void>;
  onError: (message: string) => void;
}

interface ProjectTree {
  children: Map<string, Project[]>;
  showArchived: boolean;
  expandedProjects: Set<string> | null;
  toggleProject: (id: string) => void;
}

// ui: lists/sidebar.reorder
/** One project row: its link, which drags it among its siblings, its menu and, for a branch, its expand toggle. */
function ProjectRow({
  project,
  drag,
  archived,
  depth,
  hasChildren,
  expanded,
  route,
  catalog,
  handlers,
  onToggle,
}: {
  project: Project;
  drag: CatalogDrag;
  /** It is archived, or stands under an archived project. */
  archived: boolean;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  route: Route;
  catalog: Catalog;
  handlers: CatalogHandlers;
  onToggle: () => void;
}) {
  const selected = isActive(route, 'project', project.id);
  const { ref, handle, isDragSource } = useCatalogDrag(drag, archived);
  const menu = {
    kind: 'project' as const,
    item: project,
    onEdit: () => handlers.onEditCatalog('project', project),
    // Under an archived project its own archive would change nothing.
    onArchive: archived && !project.archived ? undefined : () => handlers.onArchive(project),
    onSaved: handlers.onCatalogSaved,
    onError: handlers.onError,
  };
  return (
    <CatalogMenu {...menu}>
      <div
        ref={ref}
        className={`sidebar-context-row${hasChildren ? ' has-project-children' : ''}${isDragSource ? ' is-dragging' : ''}`}
      >
        <TaskCategoryLink
          className={`nav-item ${selected ? 'selected' : ''}`}
          style={{ paddingInlineStart: `${12 + depth * 14}px` }}
          href={routeHref({ page: 'project', id: project.id })}
          aria-current={selected ? 'page' : undefined}
          target={archived ? undefined : { page: 'project', id: project.id }}
          handleRef={handle?.ref}
          aria-describedby={handle?.['aria-describedby']}
          draggable={false}
        >
          {/* ui: lists/sidebar.projects: a dot in the project's colour, as on the Mac */}
          <span className="sidebar-project-dot" style={{ background: project.color || 'var(--tasks-grey)' }} />
          <span>{project.title}</span>
          <CategoryCount catalog={catalog} view="project" id={project.id} />
        </TaskCategoryLink>
        <CatalogMenu {...menu} />
        {hasChildren && (
          <button
            className="icon-button sidebar-project-toggle"
            aria-label={`${expanded ? 'Collapse' : 'Expand'} ${project.title}`}
            aria-expanded={expanded}
            onClick={onToggle}
          >
            <ChevronRight size={16} />
          </button>
        )}
      </div>
    </CatalogMenu>
  );
}

/** The active or the archived projects by the parent each stands under; one whose parent is not among them, by ''. */
function projectTree(catalog: Catalog, archived: boolean) {
  const active = new Set(activeProjects(catalog.projects));
  const projects = catalog.projects.filter((project) => active.has(project) !== archived && !project.inbox);
  const shown = new Set(projects.map((project) => project.id));
  const children = new Map<string, Project[]>();
  for (const project of projects) {
    const parentId = shown.has(project.parentId) ? project.parentId : '';
    children.set(parentId, [...(children.get(parentId) ?? []), project]);
  }
  return children;
}

/** The project tree under a parent, active or archived projects, each expanded branch with its children. */
function ProjectRows({
  tree,
  parentId = '',
  depth = 0,
  route,
  catalog,
  handlers,
}: {
  tree: ProjectTree;
  parentId?: string;
  depth?: number;
  route: Route;
  catalog: Catalog;
  handlers: CatalogHandlers;
}) {
  const { children, showArchived, expandedProjects, toggleProject } = tree;
  const siblings = children.get(parentId) ?? [];
  return siblings.map((project) => {
    const drag: CatalogDrag = { kind: 'project', item: project, siblings };
    const hasChildren = depth < 8 && children.has(project.id);
    const expanded = expandedProjects?.has(project.id) ?? true;
    return (
      <div key={project.id} className="sidebar-branch">
        {!showArchived && <CatalogDropZones drag={drag} />}
        <ProjectRow
          project={project}
          drag={drag}
          archived={showArchived}
          depth={depth}
          hasChildren={hasChildren}
          expanded={expanded}
          route={route}
          catalog={catalog}
          handlers={handlers}
          onToggle={() => toggleProject(project.id)}
        />
        {hasChildren && expanded && (
          <ProjectRows
            tree={tree}
            parentId={project.id}
            depth={depth + 1}
            route={route}
            catalog={catalog}
            handlers={handlers}
          />
        )}
      </div>
    );
  });
}

/** Tasks and Planning; Inbox and Today take dropped tasks and show their counts. */
function MainNavigation({ route, catalog }: { route: Route; catalog: Catalog }) {
  return (
    <nav aria-label="Main navigation">
      {navigationGroups.map((group) => (
        <section className="sidebar-section" key={group.title}>
          <h2>{group.title}</h2>
          {group.items.map(({ page, title, icon: Icon }) => (
            <TaskCategoryLink
              key={page}
              href={routeHref({ page, id: '' })}
              className={`nav-item ${isActive(route, page) ? 'selected' : ''}`}
              aria-current={isActive(route, page) ? 'page' : undefined}
              target={page === 'inbox' || page === 'today' ? { page } : undefined}
            >
              <Icon size={21} />
              <span>{title}</span>
              {(page === 'inbox' || page === 'today') && <CategoryCount catalog={catalog} view={page} />}
            </TaskCategoryLink>
          ))}
        </section>
      ))}
    </nav>
  );
}

function Favorites({ route, catalog, handlers }: { route: Route; catalog: Catalog; handlers: CatalogHandlers }) {
  const { onEditCatalog, onArchive, onCatalogSaved, onError } = handlers;
  const favorites = favoriteItems(catalog);
  if (!favorites.length) return null;
  return (
    <section className="sidebar-section">
      <h2>Favorites</h2>
      {favorites.map(({ page, id, title, color, item, icon: Icon }) => (
        <CatalogMenu
          key={`${page}-${id}`}
          kind={page}
          item={item}
          onEdit={() => onEditCatalog(page, item)}
          onArchive={'archived' in item ? () => onArchive(item) : undefined}
          onSaved={onCatalogSaved}
          onError={onError}
        >
          <div className="sidebar-context-row">
            <TaskCategoryLink
              className={`nav-item ${isActive(route, page, id) ? 'selected' : ''}`}
              href={routeHref({ page, id })}
              aria-current={isActive(route, page, id) ? 'page' : undefined}
              target={page === 'project' || page === 'label' ? { page, id } : undefined}
            >
              <Icon size={20} style={{ color: color || undefined }} />
              <span>{title}</span>
              <CategoryCount catalog={catalog} view={page} id={id} />
            </TaskCategoryLink>
            <CatalogMenu
              kind={page}
              item={item}
              onEdit={() => onEditCatalog(page, item)}
              onArchive={'archived' in item ? () => onArchive(item) : undefined}
              onSaved={onCatalogSaved}
              onError={onError}
            />
          </div>
        </CatalogMenu>
      ))}
    </section>
  );
}

/** Labels and filters, Completed tasks, the archived projects switch and Notifications. */
function SidebarBottom({
  route,
  showArchived,
  onArchived,
  onNotifications,
}: {
  route: Route;
  showArchived: boolean;
  onArchived: () => void;
  onNotifications?: () => void;
}) {
  return (
    <div className="sidebar-bottom">
      <a
        className={`nav-item ${route.page === 'catalog' ? 'selected' : ''}`}
        href="#/catalog"
        aria-current={route.page === 'catalog' ? 'page' : undefined}
      >
        <LayoutGrid size={20} />
        <span>Labels & filters</span>
      </a>
      <a
        className={`nav-item ${route.page === 'completed' ? 'selected' : ''}`}
        href="#/completed"
        aria-current={route.page === 'completed' ? 'page' : undefined}
      >
        <Archive size={20} />
        <span>Completed tasks</span>
      </a>
      <button className={`nav-item ${showArchived ? 'selected' : ''}`} aria-pressed={showArchived} onClick={onArchived}>
        <Archive size={20} />
        <span>{showArchived ? 'Show active projects' : 'Archived projects'}</span>
      </button>
      {onNotifications && (
        <button className="nav-item" onClick={onNotifications}>
          <Bell size={20} />
          <span>Notifications</span>
        </button>
      )}
    </div>
  );
}

// feature: task.drag.sidebar
export function Sidebar({
  route,
  catalog,
  onAddTask,
  onAddProject,
  onEditCatalog,
  onArchive,
  onCatalogSaved,
  onError,
  onNotifications,
}: CatalogHandlers & {
  route: Route;
  catalog: Catalog;
  onAddTask: () => void;
  onAddProject: () => void;
  /** Opens the Notifications dialog. */
  onNotifications?: () => void;
}) {
  const { projectsOpen, toggleProjects, expandedProjects, toggleProject } = useProjectsOpen(catalog);
  const [showArchived, setShowArchived] = useState(false);
  const handlers = { onEditCatalog, onArchive, onCatalogSaved, onError };
  const tree = { children: projectTree(catalog, showArchived), showArchived, expandedProjects, toggleProject };
  return (
    <aside className="sidebar">
      <Brand />
      <TaskCategoryLink
        href="#/search"
        className={`nav-item sidebar-search ${isActive(route, 'search') ? 'selected' : ''}`}
        aria-current={isActive(route, 'search') ? 'page' : undefined}
      >
        <Search size={21} />
        <span>Search</span>
      </TaskCategoryLink>
      <button className="add-task-nav" onClick={onAddTask}>
        <Plus size={26} />
        <span>Add task</span>
        <kbd>Q</kbd>
      </button>
      <MainNavigation route={route} catalog={catalog} />
      <Favorites route={route} catalog={catalog} handlers={handlers} />
      <section className="sidebar-section sidebar-projects">
        <header>
          <h2>
            <button className="sidebar-group-toggle" aria-expanded={projectsOpen} onClick={toggleProjects}>
              <ChevronDown size={14} className={projectsOpen ? '' : 'collapsed'} />
              {showArchived ? 'Archived projects' : 'My projects'}
            </button>
          </h2>
          <button className="icon-button" aria-label="Add project" onClick={onAddProject}>
            <Plus size={17} />
          </button>
        </header>
        {projectsOpen && <ProjectRows tree={tree} route={route} catalog={catalog} handlers={handlers} />}
      </section>
      <SidebarBottom
        route={route}
        showArchived={showArchived}
        onArchived={() => {
          setShowArchived((current) => !current);
          if (!projectsOpen) toggleProjects();
        }}
        onNotifications={onNotifications}
      />
    </aside>
  );
}
