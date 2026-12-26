/**
 * Whether the element belongs to a Monaco code editor. Monaco can focus a
 * plain div with an EditContext instead of a textarea, so neither
 * isContentEditable nor the tag name gives its input away.
 */
export function isInMonacoEditor(element: Element): boolean {
  return element.closest(".monaco-editor") !== null
}
