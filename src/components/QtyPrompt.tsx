import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Minus, Plus } from 'lucide-react'
import { Button, Input } from './ui'

// After every scan that adds an item: a small window with the item, a quantity (starts at 1,
// − / + or type it) and Confirm. Enter confirms, so a scanner user just scans and presses Enter.
export type QtyAsk = {
  title: string
  detail?: ReactNode
  max?: number                 // e.g. what's still open on a PO line, or what's available at the store
  confirm?: string
  onConfirm: (n: number) => void
}

// A USB scanner types the whole barcode and Enter in a few milliseconds. If that lands in the
// quantity box (the next label scanned while the window is open), it's a new scan, not a quantity.
const BARCODE = /^\d{8,}$/

// rescan: what to do with a barcode scanned while the window is open (usually the page's onScan).
export function useQtyPrompt(rescan?: (code: string) => void) {
  const [ask, setAsk] = useState<(QtyAsk & { id: number }) | null>(null)
  const seq = useRef(0)
  // While one is open, further camera reads (it keeps seeing the same label) are ignored.
  const open = (a: QtyAsk) => setAsk((cur) => cur ?? { ...a, id: ++seq.current })
  const close = () => {
    setAsk(null)
    // Give the scan box its focus back so the next scan lands there.
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>('[data-scan-input]')?.focus())
  }
  const again = (code: string) => { setAsk(null); rescan?.(code) }
  return { ask: open, prompt: ask && <QtyPrompt key={ask.id} a={ask} onClose={close} onRescan={rescan && again} /> }
}

function QtyPrompt({ a, onClose, onRescan }: { a: QtyAsk; onClose: () => void; onRescan?: (code: string) => void }) {
  const [value, setValue] = useState('1')
  // The quantity before the latest burst of typing: a scanner replaces the selected "1" in one burst,
  // so the quantity it meant to confirm is the one that sat there a moment earlier.
  const steady = useRef('1')
  useEffect(() => {
    if (BARCODE.test(value)) return
    const t = setTimeout(() => { steady.current = value }, 300)
    return () => clearTimeout(t)
  }, [value])
  const n = Number(value)
  const ok = n > 0 && (a.max == null || n <= a.max)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopImmediatePropagation(); onClose() } }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  function submit(e: FormEvent) {
    e.preventDefault()
    if (onRescan && BARCODE.test(value)) {
      // Confirm this item at the quantity it showed, then treat the new code as a fresh scan.
      const before = Number(steady.current) || 1
      const code = value.startsWith(steady.current) && BARCODE.test(value.slice(steady.current.length)) ? value.slice(steady.current.length) : value
      a.onConfirm(a.max == null ? before : Math.min(before, a.max))
      onRescan(code)
      return
    }
    if (!ok) return
    a.onConfirm(n)
    onClose()
  }
  const set = (v: string) => { setValue(v); steady.current = v }
  const step = (d: number) => set(String(Math.max(1, Math.min(a.max ?? Infinity, (Number(value) || 0) + d))))

  return (
    <div data-qty-prompt className="fixed inset-0 z-[60] flex items-center justify-center bg-zinc-950/60 p-4" onMouseDown={onClose}>
      <form role="dialog" aria-modal="true" aria-label={`Quantity for ${a.title}`} onSubmit={submit} noValidate onMouseDown={(e) => e.stopPropagation()}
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
          <Button type="submit" variant="primary" disabled={!ok && !BARCODE.test(value)}>{a.confirm ?? 'Confirm'}</Button>
        </div>
      </form>
    </div>
  )
}
