'use client'

import { useState, useTransition } from 'react'
import { Check, Copy } from 'lucide-react'

export default function ConnectorKeyForm({
  clients,
  createKey,
}: {
  clients: { id: string; name: string }[]
  createKey: (name: string, clientId: string) => Promise<{ url?: string; error?: string }>
}) {
  const [name, setName] = useState('')
  const [clientId, setClientId] = useState('')
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [pending, startTransition] = useTransition()

  return (
    <div className="bg-white rounded-xl border border-gray-100 shadow-sm p-6">
      <h2 className="text-xl font-semibold text-black mb-4">New key</h2>
      <form
        className="flex flex-col md:flex-row gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          setError(null)
          startTransition(async () => {
            const res = await createKey(name, clientId)
            if (res.error) setError(res.error)
            else if (res.url) {
              setUrl(res.url)
              setName('')
            }
          })
        }}
      >
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Name, e.g. Adeel's Claude or Sydney Gutters team"
          className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm"
        />
        <select value={clientId} onChange={(e) => setClientId(e.target.value)} className="border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">All clients (agency)</option>
          {clients.map((c) => (
            <option key={c.id} value={c.id}>
              Only {c.name}
            </option>
          ))}
        </select>
        <button disabled={pending} className="bg-black text-white py-2 px-4 rounded-lg text-sm font-medium hover:bg-gray-800 disabled:opacity-60">
          {pending ? 'Making…' : 'Make key'}
        </button>
      </form>
      {error && <p className="text-sm text-red-600 mt-3">{error}</p>}
      {url && (
        <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-4">
          <p className="text-xs text-amber-800 mb-2">
            Connector URL — copy it now, it is shown only once. Anyone with it can edit these quizzes, so share it only with the person it is for.
          </p>
          <div className="flex gap-2 items-center">
            <code className="flex-1 text-xs bg-white border border-amber-200 rounded px-2 py-1.5 break-all">{url}</code>
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard.writeText(url)
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              }}
              className="bg-white border border-gray-200 text-gray-600 py-1.5 px-3 rounded-lg text-xs flex items-center gap-1"
            >
              {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
