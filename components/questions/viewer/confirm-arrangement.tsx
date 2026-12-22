import { Check } from "lucide-react"
import { Button } from "@/components/ui/button"

/**
 * For questions answered by dragging. The server's shuffle may already show the
 * right arrangement, leaving nothing to drag and so no answer to save. Both
 * parts are shown for every unanswered question, so they reveal nothing.
 */
export function UnconfirmedHint({ noun }: { noun: string }) {
  return ` Eine unveränderte ${noun} zählt erst, wenn sie übernommen wurde.`
}

export function ConfirmArrangementButton({
  noun,
  onConfirm,
}: {
  noun: string
  onConfirm: () => void
}) {
  return (
    <Button variant="outline" size="sm" type="button" onClick={onConfirm}>
      <Check className="mr-1 h-3.5 w-3.5" />
      {noun} so übernehmen
    </Button>
  )
}
