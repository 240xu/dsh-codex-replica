import './helpers/isolated-env.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  loadMultiAgentConfig,
  parseTomlDocument,
  resolveAgentRole,
} from '../src/multi-agent-config.js'
import { buildSkillsInstructions } from '../src/responses-transport.js'
import {
  SUBSCRIPTION_VAULT_KEY,
  resolveSubscriptionAuthWithCredentials,
} from '../src/subscription-auth.js'

function tempDir(name) {
  return mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`))
}

function jwt(payload) {
  return ['e30', Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'), 'sig'].join('.')
}

function makeCredential({ accountId = 'acct_1', expires = 1, access = undefined, refresh = 'refresh-0' } = {}) {
  return {
    type: 'oauth',
    access: access ?? jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }),
    refresh,
    expires,
  }
}

function makeVaultCredentials(credential) {
  let record = {
    kind: 'grant',
    payload: {
      version: 1,
      activeId: 'account-1',
      accounts: [{ id: 'account-1', label: 'Account 1', credential }],
    },
  }
  return {
    async readRecord(key) {
      if (key !== SUBSCRIPTION_VAULT_KEY) return undefined
      return structuredClone(record)
    },
    async modifyRecord(key, mutate) {
      assert.equal(key, SUBSCRIPTION_VAULT_KEY)
      const next = await mutate(structuredClone(record))
      if (next !== undefined) record = structuredClone(next)
      return structuredClone(record)
    },
    async resolve() { return undefined },
    async set() {},
    storedCredential() { return structuredClone(record.payload.accounts[0].credential) },
  }
}

test('r12 parseTomlDocument preserves TOML 1.0 multiline basic/literal strings and ignores interior lines', () => {
  const basic = parseTomlDocument(`developer_instructions = """
You are a careful reviewer.
Use "quoted" text # not a comment
Line with backslash continuation: \\
  joined
"""
model = "gpt-6.3-astra"
`)
  assert.deepEqual(basic, {
    developer_instructions: 'You are a careful reviewer.\n'
      + 'Use "quoted" text # not a comment\n'
      + 'Line with backslash continuation: joined\n',
    model: 'gpt-6.3-astra',
  })

  const literal = parseTomlDocument(`developer_instructions = '''
Literal first line.
Literal second 'quoted' line # not a comment
Path with backslash: C:\\temp
'''
model = "gpt-6.3-astra"
`)
  assert.deepEqual(literal, {
    developer_instructions: "Literal first line.\n"
      + "Literal second 'quoted' line # not a comment\n"
      + 'Path with backslash: C:\\temp\n',
    model: 'gpt-6.3-astra',
  })

  assert.equal(
    parseTomlDocument('developer_instructions = """Single line prompt.""" # trailing comment\n').developer_instructions,
    'Single line prompt.',
  )
  assert.equal(
    parseTomlDocument("developer_instructions = '''Single literal prompt.'''\n").developer_instructions,
    'Single literal prompt.',
  )

  const escapes = parseTomlDocument(String.raw`developer_instructions = """Line1\tTab\nNew "q" \u0041
line2\\end"""
`)
  assert.deepEqual(escapes, {
    developer_instructions: 'Line1\tTab\nNew "q" A\nline2\\end',
  })

  const spill = parseTomlDocument(`developer_instructions = """
Be careful.
model = "gpt-6.3-astra"
x_feature = true
[features]
shell_tool = false
"""
`)
  assert.deepEqual(spill, {
    developer_instructions: 'Be careful.\n'
      + 'model = "gpt-6.3-astra"\n'
      + 'x_feature = true\n'
      + '[features]\n'
      + 'shell_tool = false\n',
  })

  assert.deepEqual(parseTomlDocument(`[agents.multiline_desc]
description = """
This description
spans lines.
"""
config_file = "./inline.toml"
`), {
    agents: {
      multiline_desc: {
        description: 'This description\nspans lines.\n',
        config_file: './inline.toml',
      },
    },
  })
})

test('r12 role config and config layer use TOML 1.0 multiline strings', () => {
  const home = tempDir('r12-role-multiline')
  try {
    writeFileSync(join(home, 'config.toml'), `[agents.reviewer_basic]
description = "Basic multiline role."
config_file = "./basic.toml"

[agents.reviewer_literal]
description = "Literal multiline role."
config_file = "./literal.toml"

[agents.reviewer_inline]
description = "Inline triple role."
config_file = "./inline.toml"

[agents.reviewer_spill]
description = "Spill role."
config_file = "./spill.toml"

[agents.multiline_desc]
description = """
This description
spans lines.
"""
config_file = "./inline.toml"
`)
    writeFileSync(join(home, 'basic.toml'), `developer_instructions = """
You are a careful reviewer.
Use "quoted" text # not a comment
Line with backslash continuation: \\
  joined
"""
model = "gpt-6.3-astra"
`)
    writeFileSync(join(home, 'literal.toml'), `developer_instructions = '''
Literal first line.
Literal second 'quoted' line
'''
model = "gpt-6.3-astra"
`)
    writeFileSync(join(home, 'inline.toml'), 'developer_instructions = """Single line prompt."""\n')
    writeFileSync(join(home, 'spill.toml'), `developer_instructions = """
Be careful.
model = "gpt-6.3-astra"
[features]
shell_tool = false
"""
`)

    const config = loadMultiAgentConfig({ codexHome: home, env: {} })
    const basic = resolveAgentRole(config, 'reviewer_basic')
    assert.equal(basic.config.developer_instructions,
      'You are a careful reviewer.\n'
      + 'Use "quoted" text # not a comment\n'
      + 'Line with backslash continuation: joined\n')
    assert.equal(basic.config.model, 'gpt-6.3-astra')

    const literal = resolveAgentRole(config, 'reviewer_literal')
    assert.equal(literal.config.developer_instructions,
      "Literal first line.\nLiteral second 'quoted' line\n")
    assert.equal(literal.config.model, 'gpt-6.3-astra')

    const inline = resolveAgentRole(config, 'reviewer_inline')
    assert.equal(inline.config.developer_instructions, 'Single line prompt.')

    const spill = resolveAgentRole(config, 'reviewer_spill')
    assert.equal(spill.config.developer_instructions,
      'Be careful.\nmodel = "gpt-6.3-astra"\n[features]\nshell_tool = false\n')
    assert.equal(spill.config.model, undefined)
    assert.equal(spill.config.features, undefined)

    const described = resolveAgentRole(config, 'multiline_desc')
    assert.equal(described.description, 'This description\nspans lines.\n')
    assert.equal(described.config.developer_instructions, 'Single line prompt.')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('r12 parseTomlDocument supports [[skills.config]] array-of-tables without table spill', () => {
  assert.deepEqual(parseTomlDocument(`[features]
shell_tool = false

[[skills.config]]
name = "demo"
enabled = false

[[skills.config]]
path = "/tmp/skills/x/SKILL.md"
enabled = false
`), {
    features: { shell_tool: false },
    skills: {
      config: [
        { name: 'demo', enabled: false },
        { path: '/tmp/skills/x/SKILL.md', enabled: false },
      ],
    },
  })

  assert.deepEqual(parseTomlDocument(`[skills.bundled]
enabled = true

[[skills.config]]
name = "demo"
enabled = false
`), {
    skills: {
      bundled: { enabled: true },
      config: [{ name: 'demo', enabled: false }],
    },
  })
})

test('r12 role [[skills.config]] name/path disables filter child skills and keep bundled adjacency', async () => {
  const home = tempDir('r12-role-skills-array')
  try {
    const skill = (dir, name) => {
      const root = join(home, 'skills', dir)
      mkdirSync(root, { recursive: true })
      writeFileSync(join(root, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} desc\n---\n`)
    }
    skill('demo', 'demo')
    skill('keep', 'keep')
    skill('stays', 'stays')
    const bundledDir = join(home, 'skills', '.system', 'bundled')
    mkdirSync(bundledDir, { recursive: true })
    writeFileSync(join(bundledDir, 'SKILL.md'), '---\nname: bundled-skill\ndescription: bundled desc\n---\n')

    writeFileSync(join(home, 'config.toml'), `[agents.standard]
description = "Standard role."
config_file = "./standard.toml"

[agents.bundled]
description = "Bundled role."
config_file = "./bundled.toml"

[agents.bundled_off]
description = "Bundled off role."
config_file = "./bundled_off.toml"
`)
    const keepPath = join(home, 'skills', 'keep', 'SKILL.md')
    writeFileSync(join(home, 'standard.toml'), `[features]
shell_tool = false

[[skills.config]]
name = "demo"
enabled = false

[[skills.config]]
path = ${JSON.stringify(keepPath)}
enabled = false
`)
    writeFileSync(join(home, 'bundled.toml'), `[skills.bundled]
enabled = true

[[skills.config]]
name = "demo"
enabled = false
`)
    writeFileSync(join(home, 'bundled_off.toml'), `[skills.bundled]
enabled = false

[[skills.config]]
name = "demo"
enabled = false
`)

    const config = loadMultiAgentConfig({ codexHome: home, env: {} })
    const standard = resolveAgentRole(config, 'standard')
    assert.deepEqual(standard.config.features, { shell_tool: false })
    assert.deepEqual(standard.config.skills, {
      disabledNames: ['demo'],
      disabledPaths: [keepPath],
    })

    const catalog = (roleSkills) => buildSkillsInstructions(home, false, [], {
      disabledSkillNames: roleSkills.disabledNames,
      disabledSkillPaths: roleSkills.disabledPaths,
      disableBundledSkills: roleSkills.bundledEnabled === false ? true : undefined,
    })
    const standardCatalog = await catalog(standard.config.skills)
    assert.equal(standardCatalog.includes('- demo:'), false)
    assert.equal(standardCatalog.includes('- keep:'), false)
    assert.equal(standardCatalog.includes('- stays:'), true)
    assert.equal(standardCatalog.includes('- bundled-skill:'), true)

    const bundled = resolveAgentRole(config, 'bundled')
    assert.deepEqual(bundled.config.skills, {
      bundledEnabled: true,
      disabledNames: ['demo'],
    })
    const bundledCatalog = await catalog(bundled.config.skills)
    assert.equal(bundledCatalog.includes('- demo:'), false)
    assert.equal(bundledCatalog.includes('- stays:'), true)
    assert.equal(bundledCatalog.includes('- bundled-skill:'), true)

    const bundledOff = resolveAgentRole(config, 'bundled_off')
    assert.deepEqual(bundledOff.config.skills, {
      bundledEnabled: false,
      disabledNames: ['demo'],
    })
    const bundledOffCatalog = await catalog(bundledOff.config.skills)
    assert.equal(bundledOffCatalog.includes('- demo:'), false)
    assert.equal(bundledOffCatalog.includes('- bundled-skill:'), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('r12 short expires_in stores real expiry, uses bounded skew, and never double-refreshes at the same now', async () => {
  const now = 1_000_000_000
  const cases = [
    [1, 500],
    [60, 30_000],
    [300, 150_000],
    [301, 150_500],
    [600, 300_000],
    [3600, 3_300_000],
  ]
  for (const [expiresIn, expectedRefreshOffset] of cases) {
    const credentials = makeVaultCredentials(makeCredential())
    let fetches = 0
    const fetchImpl = async () => {
      fetches += 1
      return new Response(JSON.stringify({
        access_token: jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_1', n: fetches } }),
        refresh_token: `refresh-${fetches}`,
        expires_in: expiresIn,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const first = await resolveSubscriptionAuthWithCredentials(credentials, { env: {}, now, fetchImpl })
    assert.equal(fetches, 1, `expires_in=${expiresIn} must refresh once`)
    const stored = credentials.storedCredential()
    assert.equal(stored.expires, now + expiresIn * 1000,
      `expires_in=${expiresIn} must store the real server expiry`)
    assert.equal(first.expires, stored.expires)
    assert.equal(stored.refresh, 'refresh-1')

    const second = await resolveSubscriptionAuthWithCredentials(credentials, { env: {}, now, fetchImpl })
    assert.equal(fetches, 1, `expires_in=${expiresIn} must not refresh again at the same now`)
    assert.equal(second.access, first.access)

    const beforeThreshold = await resolveSubscriptionAuthWithCredentials(credentials, {
      env: {}, now: now + expectedRefreshOffset - 1, fetchImpl,
    })
    assert.equal(fetches, 1, `expires_in=${expiresIn} must not refresh before the bounded skew threshold`)
    assert.equal(beforeThreshold.access, first.access)

    const atThreshold = await resolveSubscriptionAuthWithCredentials(credentials, {
      env: {}, now: now + expectedRefreshOffset, fetchImpl,
    })
    assert.equal(fetches, 2, `expires_in=${expiresIn} must refresh at the bounded skew threshold`)
    assert.notEqual(atThreshold.access, first.access)
    assert.equal(credentials.storedCredential().expires,
      now + expectedRefreshOffset + expiresIn * 1000)
    assert.equal(credentials.storedCredential().refresh, 'refresh-2')
  }
})

test('r12 expired short token is refreshed at resolve instead of being returned stale', async () => {
  const now = 1_700_000_000_000
  const credentials = makeVaultCredentials(makeCredential())
  let fetches = 0
  const fetchImpl = async () => {
    fetches += 1
    return new Response(JSON.stringify({
      access_token: jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_1', n: fetches } }),
      refresh_token: `refresh-${fetches}`,
      expires_in: 60,
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const first = await resolveSubscriptionAuthWithCredentials(credentials, { env: {}, now, fetchImpl })
  assert.equal(fetches, 1)
  assert.equal(credentials.storedCredential().expires, now + 60_000)

  // 0.2.20 clamped expires_in=60 to 10 minutes, so resolving 60s after the
  // real expiry still returned the stale token and skipped refresh for 240s.
  const atRealExpiry = await resolveSubscriptionAuthWithCredentials(credentials, {
    env: {}, now: now + 60_000, fetchImpl,
  })
  assert.equal(fetches, 2)
  assert.notEqual(atRealExpiry.access, first.access)
  assert.equal(credentials.storedCredential().expires, now + 120_000)
})
