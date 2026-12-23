import { expect, test } from 'bun:test'
import { upstream } from './worker'

test('events and flags go to the API host, path and query kept', () => {
  expect(upstream(new URL('https://relay.naturefunding.org/e/?ip=0&ver=1')).toString()).toBe('https://us.i.posthog.com/e/?ip=0&ver=1')
  expect(upstream(new URL('https://relay.naturefunding.org/flags/?v=2')).host).toBe('us.i.posthog.com')
})

test('scripts and remote config come from the assets host', () => {
  expect(upstream(new URL('https://relay.naturefunding.org/static/array.js')).host).toBe('us-assets.i.posthog.com')
  expect(upstream(new URL('https://relay.naturefunding.org/array/phc_x/config.js')).host).toBe('us-assets.i.posthog.com')
})

test('no path can pick another host', () => {
  for (const path of ['//example.com/collect', '/\\example.com/x', '/static/..//example.com/x', '/array/..//example.com/x', '///example.com/', '/@example.com/', '//example.com:8443/?a=//b.com'])
    expect({ path, host: upstream(new URL(`https://relay.naturefunding.org${path}`)).host }).toEqual({ path, host: 'us.i.posthog.com' })
})
