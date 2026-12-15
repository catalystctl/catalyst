import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useTranslation } from 'react-i18next';
import { buttonVariants } from '@/components/ui/button';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  onConfirm: () => void;
  onCancel: () => void;
  variant?: 'default' | 'danger' | 'warning';
  loading?: boolean;
}

const variantConfig = {
  default: {
    buttonClass: buttonVariants({ size: 'sm' }),
  },
  danger: {
    buttonClass: buttonVariants({ variant: 'destructive', size: 'sm' }),
  },
  warning: {
    buttonClass: buttonVariants({ variant: 'outline', size: 'sm', className: 'border-warning/40 text-warning hover:bg-warning/10' }),
  },
} as const;

export function ConfirmDialog({
  open,
  title,
  message,
  confirmText,
  cancelText,
  onConfirm,
  onCancel,
  variant = 'default',
  loading = false,
}: ConfirmDialogProps) {
  const { t } = useTranslation('common');
  const config = variantConfig[variant];

  return (
    <AlertDialog open={open} onOpenChange={(isOpen) => !isOpen && onCancel()}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {typeof message === 'string' ? (
            <AlertDialogDescription>{message}</AlertDialogDescription>
          ) : (
            <>
              <AlertDialogDescription className="sr-only">{title}</AlertDialogDescription>
              <div className="text-sm leading-relaxed text-muted-foreground">{message}</div>
            </>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={loading} className={buttonVariants({ variant: 'outline', size: 'sm' })}>{cancelText ?? t('actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            onClick={onConfirm}
            disabled={loading}
            className={config.buttonClass}
          >
            {loading ? t('actions.working') : confirmText ?? t('actions.confirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export default ConfirmDialog;
