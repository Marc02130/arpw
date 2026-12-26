import { beforeAll, describe, expect, it } from 'vitest'
import {
  TEST_PASSWORD,
  adminClient,
  anonClient,
  assertSupabaseUp,
  createConfirmedUser,
  deleteUser,
} from './supabaseTest'

/**
 * Database limits for account profile text. The signed-in data API must
 * enforce these on every insert and update. A value at the limit is valid.
 * One character past the limit must be rejected, and the stored row must stay
 * as it was. Client-side checks are not the boundary.
 */
const MAX_FULL_NAME_LENGTH = 200
const MAX_EMAIL_LENGTH = 255

const emailOfLength = (length: number, tag: string): string => {
  const domain = '@example.com'
  const localLength = length - domain.length
  const local = (tag.replace(/[^a-z0-9]/gi, '') + 'a'.repeat(localLength)).slice(0, localLength)
  return `${local}${domain}`
}

describe('profile text limits', () => {
  beforeAll(assertSupabaseUp)

  it('should reject a full_name update past the character limit and keep the stored name', async () => {
    const user = await createConfirmedUser('name-cap')
    try {
      const prior = 'Ada Lovelace'
      const { error: priorError } = await user.client
        .from('user_profile')
        .update({ full_name: prior })
        .eq('user_id', user.id)
      expect(priorError).toBeNull()

      const overLimit = 'N'.repeat(MAX_FULL_NAME_LENGTH + 1)
      const { error } = await user.client
        .from('user_profile')
        .update({ full_name: overLimit })
        .eq('user_id', user.id)
      expect(error).toBeTruthy()

      const { data, error: readError } = await user.client
        .from('user_profile')
        .select('full_name')
        .eq('user_id', user.id)
        .single()
      expect(readError).toBeNull()
      expect(data?.full_name).toBe(prior)
    } finally {
      await deleteUser(user.id)
    }
  })

  it('should reject a large full_name update and keep the stored name', async () => {
    const user = await createConfirmedUser('name-large')
    try {
      const prior = 'Grace Hopper'
      const { error: priorError } = await user.client
        .from('user_profile')
        .update({ full_name: prior })
        .eq('user_id', user.id)
      expect(priorError).toBeNull()

      const oversized = 'D'.repeat(100_000)
      const { error } = await user.client
        .from('user_profile')
        .update({ full_name: oversized })
        .eq('user_id', user.id)
      expect(error).toBeTruthy()

      const { data, error: readError } = await user.client
        .from('user_profile')
        .select('full_name')
        .eq('user_id', user.id)
        .single()
      expect(readError).toBeNull()
      expect(data?.full_name).toBe(prior)
    } finally {
      await deleteUser(user.id)
    }
  })

  it('should accept a full_name at the character limit', async () => {
    const user = await createConfirmedUser('name-ok')
    try {
      const atLimit = 'A'.repeat(MAX_FULL_NAME_LENGTH)
      const { error } = await user.client
        .from('user_profile')
        .update({ full_name: atLimit })
        .eq('user_id', user.id)
      expect(error).toBeNull()

      const { data, error: readError } = await user.client
        .from('user_profile')
        .select('full_name')
        .eq('user_id', user.id)
        .single()
      expect(readError).toBeNull()
      expect(data?.full_name).toBe(atLimit)
    } finally {
      await deleteUser(user.id)
    }
  })

  it('should reject an email update past the character limit and keep the stored email', async () => {
    const user = await createConfirmedUser('email-cap')
    try {
      const overLimit = emailOfLength(MAX_EMAIL_LENGTH + 1, user.id)
      expect(overLimit).toHaveLength(MAX_EMAIL_LENGTH + 1)

      const { error } = await user.client
        .from('user_profile')
        .update({ email: overLimit })
        .eq('user_id', user.id)
      expect(error).toBeTruthy()

      const { data, error: readError } = await user.client
        .from('user_profile')
        .select('email')
        .eq('user_id', user.id)
        .single()
      expect(readError).toBeNull()
      expect(data?.email).toBe(user.email)
    } finally {
      await deleteUser(user.id)
    }
  })

  it('should accept an email at the character limit', async () => {
    const user = await createConfirmedUser('email-ok')
    try {
      const atLimit = emailOfLength(MAX_EMAIL_LENGTH, user.id)
      expect(atLimit).toHaveLength(MAX_EMAIL_LENGTH)

      const { error } = await user.client
        .from('user_profile')
        .update({ email: atLimit })
        .eq('user_id', user.id)
      expect(error).toBeNull()

      const { data, error: readError } = await user.client
        .from('user_profile')
        .select('email')
        .eq('user_id', user.id)
        .single()
      expect(readError).toBeNull()
      expect(data?.email).toBe(atLimit)
    } finally {
      await deleteUser(user.id)
    }
  })

  it('should accept an insert of profile text at the character limits', async () => {
    const user = await createConfirmedUser('insert-ok')
    try {
      const { error: deleteError } = await adminClient()
        .from('user_profile')
        .delete()
        .eq('user_id', user.id)
      expect(deleteError).toBeNull()

      const fullName = 'B'.repeat(MAX_FULL_NAME_LENGTH)
      const email = emailOfLength(MAX_EMAIL_LENGTH, `ins${user.id}`)
      const { error } = await user.client.from('user_profile').insert({
        user_id: user.id,
        email,
        full_name: fullName,
      })
      expect(error).toBeNull()

      const { data, error: readError } = await user.client
        .from('user_profile')
        .select('email, full_name')
        .eq('user_id', user.id)
        .single()
      expect(readError).toBeNull()
      expect(data?.full_name).toBe(fullName)
      expect(data?.email).toBe(email)
    } finally {
      await deleteUser(user.id)
    }
  })

  it('should reject an insert of an oversized full_name and not store it', async () => {
    const user = await createConfirmedUser('insert-name')
    try {
      const { error: deleteError } = await adminClient()
        .from('user_profile')
        .delete()
        .eq('user_id', user.id)
      expect(deleteError).toBeNull()

      const { error } = await user.client.from('user_profile').insert({
        user_id: user.id,
        email: `kept-${user.id}@example.com`,
        full_name: 'I'.repeat(100_000),
      })
      expect(error).toBeTruthy()

      const { data, error: readError } = await user.client
        .from('user_profile')
        .select('full_name')
        .eq('user_id', user.id)
        .maybeSingle()
      expect(readError).toBeNull()
      expect(data).toBeNull()
    } finally {
      await deleteUser(user.id)
    }
  })

  it('should reject an insert of an oversized email and not store it', async () => {
    const user = await createConfirmedUser('insert-email')
    try {
      const { error: deleteError } = await adminClient()
        .from('user_profile')
        .delete()
        .eq('user_id', user.id)
      expect(deleteError).toBeNull()

      const { error } = await user.client.from('user_profile').insert({
        user_id: user.id,
        email: emailOfLength(MAX_EMAIL_LENGTH + 1, `bad${user.id}`),
        full_name: 'Pat',
      })
      expect(error).toBeTruthy()

      const { data, error: readError } = await user.client
        .from('user_profile')
        .select('email')
        .eq('user_id', user.id)
        .maybeSingle()
      expect(readError).toBeNull()
      expect(data).toBeNull()
    } finally {
      await deleteUser(user.id)
    }
  })

  it('should not persist an oversized full_name supplied at signup', async () => {
    const email = `it-signup-name-${crypto.randomUUID()}@example.com`
    const huge = 'S'.repeat(100_000)
    const { data, error } = await anonClient().auth.signUp({
      email,
      password: TEST_PASSWORD,
      options: { data: { full_name: huge } },
    })

    if (!data.user) {
      expect(error).toBeTruthy()
      return
    }

    try {
      const { data: profile, error: readError } = await adminClient()
        .from('user_profile')
        .select('full_name')
        .eq('user_id', data.user.id)
        .maybeSingle()
      expect(readError).toBeNull()
      expect((profile?.full_name ?? '').length).toBeLessThanOrEqual(MAX_FULL_NAME_LENGTH)
    } finally {
      await deleteUser(data.user.id)
    }
  })
})
