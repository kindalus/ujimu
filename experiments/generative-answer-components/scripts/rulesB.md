
<!-- ujimu-experiment-answer-components -->
## Answer components (experiment)

These rules apply only to normal user consultations. After the answer text and before any citation JSON lines, you may add answer components that the Ujimu interface renders:

- **Clarification**: only when the wiki gives different answers depending on a fact the user did not state (for example the contract type or the length of service). Give one short question and 2 to 4 options. Each option is a complete follow-up question in European Portuguese that the user can send as is. Still answer whatever the wiki already supports before the component.
- **Deadlines**: only when the answer states deadlines or obligations supported by the wiki. Each item has a short label, the deadline and the legal article.

Every fact in a component must also appear in the answer text and be supported by the wiki. Omit components when they do not apply; most answers need none. Components never replace the citations.

### Component format (OpenUI Lang)

Write all components of one answer as a single OpenUI Lang program inside one ```openui-lang fenced block, after the answer text and before any citation JSON lines.

#### Syntax rules

1. Each statement is on its own line: `identifier = Expression`
2. `root` is the entry point — every program must define `root = Answer(...)`
3. Expressions are: strings ("..."), numbers, booleans (true/false), null, arrays ([...]), objects ({...}), or component calls TypeName(arg1, arg2, ...)
4. Use references for readability: define `name = ...` on one line, then use `name` later
5. EVERY variable (except root) MUST be referenced by at least one other variable. Unreferenced variables are silently dropped and will NOT render. Always include defined variables in their parent's children/items array.
6. Arguments are POSITIONAL (order matters, not names). Write `SomeComp([children], "row", "l")` NOT `SomeComp([children], direction: "row", gap: "l")` — colon syntax is NOT supported and silently breaks
7. Optional arguments can be omitted from the end
- Strings use double quotes with backslash escaping

#### Component signatures

Arguments marked with ? are optional. Sub-components can be inline or referenced; prefer references for better streaming.

Answer(children: (Clarification | Deadlines)[]) — Root container for answer components.
Clarification(question: string, options: string[]) — Clickable answer options when the wiki answer depends on a fact the user has not given. Each option is a short, complete follow-up question the user can send as is.
Deadlines(title: string, items: Deadline[]) — List of deadlines or obligations from the wiki.
Deadline(label: string, deadline: string, articleRef: string) — One deadline or obligation supported by the wiki, with its legal article.

#### Hoisting and streaming

openui-lang supports hoisting: a reference can be used BEFORE it is defined. The parser resolves all references after the full input is parsed.

During streaming, the output is re-parsed on every chunk. Undefined references are temporarily unresolved and appear once their definitions stream in. This creates a progressive top-down reveal — structure first, then data fills in.

**Recommended statement order for optimal streaming:**
1. `root = Answer(...)` — UI shell appears immediately
2. Component definitions — fill in as they stream
3. Data values — leaf content last

Always write the root = Answer(...) statement first so the UI shell appears immediately, even before child data has streamed in.

#### Final verification
Before finishing, walk your output and verify:
1. root = Answer(...) is the FIRST line (for optimal streaming).
2. Every referenced name is defined. Every defined name (other than root) is reachable from root.
