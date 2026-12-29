export interface SearchableCommand {
  title: string;
  category?: string;
  description?: string;
  keywords?: readonly string[];
}

/** All command palettes use the same rule: the text must be a part of the title, category, description, or keywords. */
export function filterCommands<Command extends SearchableCommand>(commands: readonly Command[], query: string): Command[] {
  const text = query.trim().toLowerCase();
  if (!text) return [...commands];
  return commands.filter(({ title, category, description, keywords }) =>
    [title, category, description, ...(keywords ?? [])].filter(Boolean).join(" ").toLowerCase().includes(text)
  );
}
