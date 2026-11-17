import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { formatAmount } from '../lib/format'

export default function RepaymentDialog({ entries, accounts, busy = false, error = '', onClose, onConfirm }) {
  const [account, setAccount] = useState('original')
  const dialog = useRef(null)
  useEffect(() => {
    const previous = document.activeElement
    dialog.current?.showModal()
    return () => { dialog.current?.close(); previous?.focus() }
  }, [])
  const total = entries.reduce((sum, tx) => sum + Math.round((Number(tx.owedAmount) || 0) * 100), 0) / 100
  const originalName = entries.length === 1 ? accounts.find((a) => a.id === Number(entries[0].accountId))?.name : null
  return createPortal(
    <dialog ref={dialog} aria-labelledby="repayment-title" onCancel={(event) => { event.preventDefault(); if (!busy) onClose() }}
      className="m-auto w-[calc(100%_-_32px)] max-w-[398px] rounded-3xl border border-hairline bg-card p-5 text-txt-primary backdrop:bg-black/60">
      <h2 id="repayment-title" className="text-lg font-semibold">Repayment received</h2>
      <p className="mt-2 text-2xl font-semibold tabular-nums text-accent">{formatAmount(total)}</p>
      <label htmlFor="repayment-account" className="mb-2 mt-5 block text-sm text-txt-secondary">Received into</label>
      <select id="repayment-account" autoFocus value={account} disabled={busy} onChange={(event) => setAccount(event.target.value)}
        className="min-h-[48px] w-full rounded-xl border border-hairline bg-elevated px-3 text-sm">
        <option value="original">{entries.length === 1 ? `Original account${originalName ? ` (${originalName})` : ''}` : 'Original accounts (each transaction)'}</option>
        {accounts.filter((a) => a.usage !== 'investment').map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
      </select>
      {error && <p role="alert" className="mt-3 text-sm text-expense">{error}</p>}
      <div className="mt-5 flex gap-3">
        <button type="button" disabled={busy} onClick={onClose} className="min-h-[48px] flex-1 rounded-xl border border-hairline text-sm disabled:opacity-50">Cancel</button>
        <button type="button" disabled={busy} onClick={() => onConfirm(account === 'original' ? null : Number(account))}
          className="min-h-[48px] flex-1 rounded-xl bg-accent px-3 text-sm font-semibold text-black disabled:opacity-50">{busy ? 'Saving…' : 'Confirm repayment'}</button>
      </div>
    </dialog>, document.body,
  )
}
