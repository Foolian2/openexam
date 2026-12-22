import { Eye, EyeOff } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { areResultsVisible } from "@/lib/result-visibility"

/** Whether students see their results, by the rule that decides it for them. */
export function ResultsBadge({
  exam,
}: {
  exam: Parameters<typeof areResultsVisible>[0]
}) {
  const visible = areResultsVisible(exam)
  const label = visible
    ? "Ergebnisse für Schüler:innen sichtbar"
    : exam.showResults
      ? "Ergebnisse freigegeben – sichtbar, sobald die Prüfung als bewertet markiert ist"
      : "Ergebnisse für Schüler:innen verborgen"
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge
          role="img"
          aria-label={label}
          variant={visible ? "default" : "secondary"}
          className={
            visible
              ? "bg-success text-success-foreground"
              : "text-muted-foreground"
          }
        >
          {visible ? <Eye /> : <EyeOff />}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
