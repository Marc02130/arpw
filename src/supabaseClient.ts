import { createClient } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    'Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY. Copy .env.example to .env and run `supabase start`.'
  )
}

// Sign-in, sign-up confirmation, and password-reset links all use PKCE, so a
// legitimate redirect only ever carries `?code=`, which auth-js exchanges only
// when this browser holds the matching code verifier. Session tokens in the URL
// can only come from someone else's session, so they are never adopted.
const IMPLICIT_SESSION_PARAMS = [
  'access_token',
  'refresh_token',
  'expires_in',
  'expires_at',
  'token_type',
  'provider_token',
  'provider_refresh_token',
]

const stripImplicitSessionFromUrl = (): boolean => {
  if (typeof window === 'undefined' || !window.location) return false

  const url = new URL(window.location.href)
  const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''))
  const found = IMPLICIT_SESSION_PARAMS.some(
    (name) => url.searchParams.has(name) || hashParams.has(name)
  )
  if (!found) return false

  for (const name of [...IMPLICIT_SESSION_PARAMS, 'type']) {
    url.searchParams.delete(name)
    hashParams.delete(name)
  }
  const hash = hashParams.toString()
  url.hash = hash ? `#${hash}` : ''
  try {
    window.history.replaceState(window.history.state, '', url.toString())
  } catch {
    // The tokens are still ignored below even if the address bar can't be rewritten.
  }
  return true
}

const urlCarriedImplicitSession = stripImplicitSessionFromUrl()

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storageKey: 'arpw-auth',
    autoRefreshToken: true,
    persistSession: true,
    flowType: 'pkce',
    detectSessionInUrl: !urlCarriedImplicitSession,
  },
})

// Database types for better TypeScript support
export interface Database {
  public: {
    Tables: {
      user_profile: {
        Row: {
          user_id: string
          email: string
          full_name: string | null
          created_at: string
          updated_at: string
        }
        Insert: {
          user_id: string
          email: string
          full_name?: string | null
          created_at?: string
          updated_at?: string
        }
        Update: {
          user_id?: string
          email?: string
          full_name?: string | null
          created_at?: string
          updated_at?: string
        }
      }
      references: {
        Row: {
          file_id: string
          user_id: string
          document_type: 'reference'
          file_name: string
          file_size: number
          uploaded_at: string
        }
        Insert: {
          file_id: string
          user_id: string
          document_type: 'reference'
          file_name: string
          file_size: number
          uploaded_at?: string
        }
        Update: {
          file_id?: string
          user_id?: string
          document_type?: 'reference'
          file_name?: string
          file_size?: number
          uploaded_at?: string
        }
      }
      examples: {
        Row: {
          file_id: string
          user_id: string
          document_type: 'example'
          file_name: string
          file_size: number
          uploaded_at: string
        }
        Insert: {
          file_id: string
          user_id: string
          document_type: 'example'
          file_name: string
          file_size: number
          uploaded_at?: string
        }
        Update: {
          file_id?: string
          user_id?: string
          document_type?: 'example'
          file_name?: string
          file_size?: number
          uploaded_at?: string
        }
      }
      user_papers: {
        Row: {
          paper_id: string
          user_id: string
          title: string
          content: string
          sections: string[]
          paper_type: 'Empirical Study' | 'Literature Review' | 'Theoretical Paper' | 'Case Study'
          citation_style: 'APA' | 'MLA' | 'Chicago'
          output_format: 'word' | 'markdown'
          version: number
          created_at: string
          status: 'draft' | 'completed'
          attribution: unknown
          research_prompt: string
          outline: string
        }
        Insert: {
          paper_id: string
          user_id: string
          title: string
          content: string
          sections: string[]
          paper_type: 'Empirical Study' | 'Literature Review' | 'Theoretical Paper' | 'Case Study'
          citation_style: 'APA' | 'MLA' | 'Chicago'
          output_format: 'word' | 'markdown'
          version?: number
          created_at?: string
          status?: 'draft' | 'completed'
          attribution?: unknown
          research_prompt?: string
          outline?: string
        }
        Update: {
          paper_id?: string
          user_id?: string
          title?: string
          content?: string
          sections?: string[]
          paper_type?: 'Empirical Study' | 'Literature Review' | 'Theoretical Paper' | 'Case Study'
          citation_style?: 'APA' | 'MLA' | 'Chicago'
          output_format?: 'word' | 'markdown'
          version?: number
          created_at?: string
          status?: 'draft' | 'completed'
          attribution?: unknown
          research_prompt?: string
          outline?: string
        }
      }
      paper_references: {
        Row: {
          paper_id: string
          file_id: string
        }
        Insert: {
          paper_id: string
          file_id: string
        }
        Update: {
          paper_id?: string
          file_id?: string
        }
      }
    }
  }
}

