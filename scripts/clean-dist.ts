/** Remove stale build output so a renamed or deleted source file cannot ship. */
import { rmSync } from 'node:fs'

rmSync(new URL('../dist', import.meta.url), { recursive: true, force: true })
