import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Minus, Plus } from 'lucide-react'
import { Button, Input } from './ui'

// After every scan that adds an item: a small window with the item, a quantity (starts at 1,
// − / + or type it) and Confirm. Enter confirms, so a scanner user just scans and presses Enter.
export type QtyAsk = {
  title: string
  detail?: ReactNode
  max?: number                 // e.g. what's still open on a PO line
  confirm?: string
  onConfirm: (n: number) => void
}

export function useQtyPrompt() {
  const [ask, setAsk] = useState<QtyAsk | null>(null)
  // While one is open, further scans (a camera keeps reading the same label) are ignored.
  const open = (a: QtyAsk) => setAsk((cur) => cur ?? a)
  const close = () => {
    setAsk(null)
    // Give the scan box its focus back so the next scan lands there.
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>('[data-scan-input]')?.focus())
  }
  return { ask: open, prompt: ask && <QtyPrompt key={ask.title} a={ask} onClose={close} /> }
}

function QtyPrompt({ a, onClose }: { a: QtyAsk; onClose: () => void }) {
  const [value, setValue] = useState('1')
  const n = Number(value)
  const ok = n > 0 && (a.max == null || n <= a.max)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopImmediatePropagation(); onClose() } }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  function submit(e: FormEvent) {
    e.preventDefault()
    if (!ok) return
    a.onConfirm(n)
    onClose()
  }
  const step = (d: number) => setValue(String(Math.max(1, Math.min(a.max ?? Infinity, (Number(value) || 0) + d))))

  return (
    <div data-qty-prompt className="fixed inset-0 z-[60] flex items-center justify-center bg-zinc-950/60 p-4" onMouseDown={onClose}>
      <form role="dialog" aria-modal="true" aria-label={`Quantity for ${a.title}`} onSubmit={submit} onMouseDown={(e) => e.stopPropagation()}
        className="w-full max-w-sm rounded-xl bg-white p-5 shadow-2xl">
        <p className="text-base font-semibold">{a.title}</p>
        {a.detail && <p className="mt-0.5 text-sm text-zinc-600">{a.detail}</p>}
        <label className="mt-4 block text-xs font-medium text-zinc-700" htmlFor="qty-prompt">Quantity</label>
        <div className="mt-1 flex items-center gap-2">
          <Button type="button" className="h-12 w-12 justify-center" onClick={() => step(-1)} aria-label="One less"><Minus className="size-5" /></Button>
          <Input id="qty-prompt" type="number" min="1" step="any" max={a.max} value={value} autoFocus onFocus={(e) => e.target.select()}
            onChange={(e) => setValue(e.target.value)} className="h-12 text-center text-xl font-semibold" />
          <Button type="button" className="h-12 w-12 justify-center" onClick={() => step(1)} aria-label="One more"><Plus className="size-5" /></Button>
        </div>
        {a.max != null && <p className={`mt-1.5 text-xs ${n > a.max ? 'text-red-700' : 'text-zinc-600'}`}>Up to {a.max}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <Button type="button" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!ok}>{a.confirm ?? 'Confirm'}</Button>
        </div>
      </form>
    </div>
  )
}
