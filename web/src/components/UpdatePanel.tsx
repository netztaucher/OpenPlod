import { getRuntime } from '@/lib/runtime'
import { t } from '@/i18n'

/**
 * Updater intentionally disabled on this custom local build so upstream releases
 * never overwrite local customizations.
 */
export function UpdatePanel() {
  if (getRuntime().mode !== 'desktop') return null
  return (
    <div className="grid gap-1 pt-2 text-sm">
      <p role="status" className="text-muted-foreground">
        {t('Updates are disabled for this custom local build.')}
      </p>
    </div>
  )
}
