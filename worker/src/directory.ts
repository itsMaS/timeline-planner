import { DurableObject } from 'cloudflare:workers'
import type { Env } from './env'

export type Role = 'edit' | 'suggest' | 'view' | 'api'
export type Tokens = Partial<Record<Role, string | null>>

/**
 * The token → project map: one singleton Durable Object (named "directory")
 * that every request asks first. Tokens are the old Supabase ones, copied as
 * they are, so every existing link and API token keeps working.
 */
export class Directory extends DurableObject<Env> {
  private sql: SqlStorage

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`create table if not exists tokens (token text primary key, project text not null, role text not null)`)
    this.sql.exec(`create index if not exists tokens_project on tokens (project, role)`)
  }

  lookup(token: string): { project: string; role: Role } | null {
    if (!token) return null
    const row = this.sql.exec<{ project: string; role: Role }>(`select project, role from tokens where token = ?`, token).toArray()[0]
    return row ? { project: row.project, role: row.role } : null
  }

  /** Replace every token of a project (create / import). */
  setTokens(project: string, tokens: Tokens): void {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`delete from tokens where project = ?`, project)
      for (const [role, token] of Object.entries(tokens)) {
        if (token) this.sql.exec(`insert or replace into tokens (token, project, role) values (?, ?, ?)`, token, project, role)
      }
    })
  }

  /** Swap the token of one role (regenerate / rotate / revoke with null). */
  setToken(project: string, role: Role, token: string | null): void {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`delete from tokens where project = ? and role = ?`, project, role)
      if (token) this.sql.exec(`insert into tokens (token, project, role) values (?, ?, ?)`, token, project, role)
    })
  }

  removeProject(project: string): void {
    this.sql.exec(`delete from tokens where project = ?`, project)
  }

  projects(): string[] {
    return this.sql.exec<{ project: string }>(`select distinct project from tokens order by project`).toArray().map(r => r.project)
  }
}
