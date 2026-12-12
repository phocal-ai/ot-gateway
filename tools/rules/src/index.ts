import { codecPurity, workspaceImports } from "./checks/Boundaries.ts"
import { referenceRepos, runtimeDependencies } from "./checks/Dependencies.ts"
import { platformTests } from "./checks/PlatformTests.ts"
import { publicSurface } from "./checks/PublicSurface.ts"
import { testSleeps } from "./checks/TestSleeps.ts"
import { tlaModels } from "./checks/TlaModels.ts"
import { wallClock } from "./checks/WallClock.ts"
import type { Repo, Violation } from "./Repo.ts"

/** Every check, by the name RULES.md gives it. */
export const checks: ReadonlyArray<readonly [string, (repo: Repo) => ReadonlyArray<Violation>]> = [
  ["runtime-deps", runtimeDependencies],
  ["reference-repos", referenceRepos],
  ["codec-purity", codecPurity],
  ["workspace-imports", workspaceImports],
  ["wall-clock", wallClock],
  ["public-surface", publicSurface],
  ["test-sleeps", testSleeps],
  ["platform-tests", platformTests],
  ["tla-models", tlaModels]
]
