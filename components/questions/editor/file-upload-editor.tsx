"use client"

import { useState } from "react"
import { X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { Slider } from "@/components/ui/slider"
import { HelpTip } from "@/components/help-tip"
import type { FileUploadConfig } from "@/lib/types/questions"
import { effectiveMaxFileSizeMB, MAX_UPLOAD_MB } from "@/lib/upload-budget"
import {
  ALLOWED_EXTENSION_RE,
  invalidExtensionMessage,
  normalizeExtensions,
} from "@/lib/file-extensions"

const COMMON_EXTENSIONS = [
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".jpg",
  ".png",
  ".zip",
  ".txt",
  ".py",
  ".js",
]

interface FileUploadEditorProps {
  config: FileUploadConfig
  onChange: (config: FileUploadConfig) => void
}

export function FileUploadEditor({ config, onChange }: FileUploadEditorProps) {
  const [customExt, setCustomExt] = useState("")
  const [customError, setCustomError] = useState("")
  // A stored list may be unnormalised; any change here writes it back clean.
  const allowed = normalizeExtensions(config.allowedExtensions)
  const custom = allowed.filter((e) => !COMMON_EXTENSIONS.includes(e))

  function toggleExtension(ext: string) {
    const updated = allowed.includes(ext)
      ? allowed.filter((e) => e !== ext)
      : [...allowed, ext]
    onChange({ ...config, allowedExtensions: updated })
  }

  function addCustomExtension(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter") return
    e.preventDefault()
    const entered = normalizeExtensions([customExt])
    if (entered.length === 0) return
    const valid = entered.filter((ext) => ALLOWED_EXTENSION_RE.test(ext))
    const invalid = entered.filter((ext) => !ALLOWED_EXTENSION_RE.test(ext))
    if (valid.length > 0) {
      onChange({
        ...config,
        allowedExtensions: normalizeExtensions([...allowed, ...valid]),
      })
    }
    // What could not be added stays in the field, to be corrected.
    setCustomExt(invalid.join(", "))
    setCustomError(invalid.map(invalidExtensionMessage).join(". "))
  }

  return (
    <div className="space-y-4">
      <div>
        <span className="flex items-center gap-1.5">
          <Label>Erlaubte Dateiformate</Label>
          <HelpTip content="Nur Dateien mit diesen Endungen können hochgeladen werden. Wählen Sie die Formate, in denen Sie die Lösungen erwarten, z.B. .pdf für Dokumente." />
        </span>
        <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-5">
          {COMMON_EXTENSIONS.map((ext) => (
            <label
              key={ext}
              className="flex cursor-pointer items-center gap-1.5"
            >
              <Checkbox
                checked={allowed.includes(ext)}
                onCheckedChange={() => toggleExtension(ext)}
              />
              <span className="font-mono text-xs">{ext}</span>
            </label>
          ))}
        </div>
        <Input
          value={customExt}
          onChange={(e) => {
            setCustomExt(e.target.value)
            setCustomError("")
          }}
          onKeyDown={addCustomExtension}
          placeholder="Weitere Erweiterung (Enter)"
          aria-label="Weitere Erweiterung"
          aria-invalid={customError !== ""}
          className="mt-2"
        />
        {customError && (
          <p className="mt-1 text-xs text-destructive">{customError}</p>
        )}
        {custom.length > 0 && (
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            Benutzerdefiniert:
            {custom.map((ext) => (
              <Button
                key={ext}
                type="button"
                variant="outline"
                size="sm"
                className="h-6 font-mono text-xs"
                aria-label={`${ext} entfernen`}
                onClick={() => toggleExtension(ext)}
              >
                {ext}
                <X className="h-3 w-3" />
              </Button>
            ))}
          </div>
        )}
      </div>

      <div>
        <div className="mb-2 flex items-center justify-between">
          <Label>Maximale Dateigrösse</Label>
          <span className="text-sm font-medium">
            {effectiveMaxFileSizeMB(config)} MB
          </span>
        </div>
        <Slider
          min={1}
          max={MAX_UPLOAD_MB}
          step={1}
          value={[effectiveMaxFileSizeMB(config)]}
          onValueChange={([v]) => onChange({ ...config, maxFileSizeMB: v })}
        />
      </div>

      <div>
        <Label htmlFor="instructions">Anweisungen für Schüler:innen</Label>
        <Textarea
          id="instructions"
          value={config.instructions}
          onChange={(e) =>
            onChange({ ...config, instructions: e.target.value })
          }
          placeholder="z.B. Laden Sie Ihre Lösung als PDF hoch..."
          rows={3}
          className="mt-1"
        />
      </div>
    </div>
  )
}
