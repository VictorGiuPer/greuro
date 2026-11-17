import { CalendarDays } from 'lucide-react'
import { formatAmount } from '../../lib/format'
import useCountUp from '../../lib/useCountUp'

/** Income remaining after net expenses and investment contributions. */
export default function IncomeLeftCard({ amount }) {
  const net = useCountUp(amount)
  const negative = amount < 0
  return (
    <section className="rounded-card border border-hairline bg-card p-4">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-medium text-txt-secondary">Income left</h2>
        <CalendarDays size={16} className="text-txt-muted" aria-hidden="true" />
      </div>
      <div
        className={`text-xl font-bold tabular-nums ${negative ? 'text-expense' : 'text-accent'}`}
      >
        {negative ? '-' : ''}
        {formatAmount(net)}
      </div>
    </section>
  )
}
