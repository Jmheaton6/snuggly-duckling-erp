import { useSearchParams } from 'react-router-dom'

// Deep links from the Ripple view: /inventory?open=12 opens that item, /sales-orders?open=165 that order.
export function useLinkedId(): number | null {
  const [params] = useSearchParams()
  const n = Number(params.get('open'))
  return n > 0 ? n : null
}
