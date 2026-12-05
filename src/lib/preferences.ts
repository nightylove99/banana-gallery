import { readApiJson } from '@/api'
import type { PersonalPreferences } from '@/types'

export async function preferenceRequest<T>(url = '/preferences', method = 'GET', body?: unknown): Promise<T> {
  // Storage backups and verification can take longer than the standard API timeout.
  const response = await fetch('/api' + url, {
    method,
    redirect: 'manual',
    ...(body === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  return readApiJson<T>(response, method === 'GET' ? '读取设置失败' : '保存设置失败')
}

export const fetchPreferences = () => preferenceRequest<PersonalPreferences>()
