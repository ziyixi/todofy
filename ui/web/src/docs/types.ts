import type { ComponentType } from 'react';

/** One live example on a component's page: the component drawing it and the React code that writes it. */
export interface Example {
  title: string;
  /** One or two sentences on when this form is the right one. */
  note?: string;
  Demo: ComponentType;
  /** The React that draws the example, as an app would write it. */
  code: string;
  /** How the stage lays the example out: a wrapping row (default), a column, or centred alone. */
  layout?: 'row' | 'column' | 'center';
}

export interface Prop {
  name: string;
  type: string;
  default?: string;
  note: string;
}

/** A component's page beyond its registry line. */
export interface ComponentDoc {
  examples: Example[];
  /** The props of each React export, by export name. */
  props: { component: string; rows: Prop[] }[];
  /** When to use it. */
  use: string[];
  /** What not to do with it (and what to use instead). */
  avoid: string[];
  /** Keyboard and screen reader behaviour. */
  access: string[];
  /** The markup contract for pages without React, when it is more than the HTML tab shows. */
  markup?: string;
}
