import { HUES } from '@ziyixi/ui-tokens'
import { describe, expect, it } from 'vitest'
import { APPS, GROUPS, ICONS, appUrl } from '../src/index.ts'

describe('app list', () => {
  it('has one entry per app with a known group, icon and hue', () => {
    expect(new Set(APPS.map((app) => app.id)).size).toBe(APPS.length)
    expect(new Set(APPS.map((app) => app.name)).size).toBe(APPS.length)
    for (const app of APPS) {
      expect(GROUPS.map((group) => group.id), app.id).toContain(app.group)
      expect(Object.keys(ICONS), app.id).toContain(app.icon)
      expect(Object.keys(HUES), app.id).toContain(app.hue)
    }
  })

  it('opens every app on its own https page, in the zone of the page that links to it', () => {
    for (const app of APPS) {
      expect(app.host, app.id).toMatch(/^[a-z0-9-]+$/)
      expect(app.path, app.id).toMatch(/^\/[a-z_/]*$/)
    }
    const tasks = APPS.find((app) => app.id === 'tasks')
    const links = APPS.find((app) => app.id === 'links')
    if (tasks === undefined || links === undefined) throw new Error('missing app')
    expect(appUrl(tasks, { hostname: 'home.example.org' })).toBe('https://tasks.example.org/')
    expect(appUrl(links, { hostname: 'watch.example.org' })).toBe('https://s.example.org/_/')
    expect(appUrl(tasks, { hostname: 'localhost' })).toBe('https://tasks.localhost/')
  })
})
