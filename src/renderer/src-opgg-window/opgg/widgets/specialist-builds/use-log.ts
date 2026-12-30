import { useInstance } from '@renderer-shared/shards'
import { LoggerRenderer } from '@renderer-shared/shards/logger'
import { watch } from 'vue'

const NAMESPACE = 'specialist-builds'

/**
 * [lolps] Writes `line()` to the application log each time it changes, so a real champion
 * select can be checked afterwards. Lines carry game and champion numbers only: never a
 * player name or identifier. An empty line is not written.
 */
/**
 * [lolps] Writes one line when something happens that the state lines cannot explain: what the
 * client answered when an import could not go through. Same rule: numbers, addresses of the
 * local interface and the fixed public account's label only.
 */
export function useSpecialistNote() {
  const logger = useInstance(LoggerRenderer)
  return (text: string) => {
    if (text) void Promise.resolve(logger.info(NAMESPACE, text)).catch(() => {})
  }
}

export function useSpecialistLog(line: () => string) {
  const logger = useInstance(LoggerRenderer)
  watch(
    line,
    (text) => {
      if (text) void Promise.resolve(logger.info(NAMESPACE, text)).catch(() => {})
    },
    { immediate: true }
  )
}
