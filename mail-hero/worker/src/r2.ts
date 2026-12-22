/** Where an R2 listing goes on: after `cursor`, or from the start without one. */
export const startAt = (cursor: string | null | undefined): { cursor?: string } => (cursor ? { cursor } : {});
