import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import { cn } from './cn';

export type ToastVariant = 'default' | 'ok' | 'warn' | 'bad';

export interface ToastOptions {
  title: string;
  description?: string;
  variant?: ToastVariant;
  /** 自动关闭毫秒数；0 表示不自动关闭。默认 3000。 */
  duration?: number;
}

export interface ToastItem extends Required<Pick<ToastOptions, 'title' | 'variant' | 'duration'>> {
  id: number;
  description?: string;
}

export interface ToastApi {
  /** 当前队列（右上角堆叠顺序，旧 → 新）。 */
  toasts: ToastItem[];
  /** 入队一条 toast，返回 id。 */
  toast: (options: ToastOptions) => number;
  dismiss: (id: number) => void;
}

const DEFAULT_DURATION = 3000;

const ToastContext = createContext<ToastApi | null>(null);

const variantIconClass: Record<ToastVariant, string> = {
  default: 'text-primary',
  ok: 'text-ok',
  warn: 'text-warn',
  bad: 'text-bad',
};

function ToastIcon({ variant }: { variant: ToastVariant }) {
  const className = cn('mt-0.5 h-4 w-4 shrink-0', variantIconClass[variant]);
  if (variant === 'ok') return <CheckCircle2 className={className} aria-hidden />;
  if (variant === 'warn' || variant === 'bad') return <AlertCircle className={className} aria-hidden />;
  return <Info className={className} aria-hidden />;
}

/**
 * 轻量 toast：context + 队列，右上角堆叠，默认 3s 自动消失，可手动关。
 * 不引入 sonner/radix-toast，避免额外依赖与全局样式。
 */
export function ToastProvider({ children, max = 4 }: { children: ReactNode; max?: number }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const toast = useCallback(
    (options: ToastOptions) => {
      const id = nextId.current++;
      const item: ToastItem = {
        id,
        title: options.title,
        description: options.description,
        variant: options.variant ?? 'default',
        duration: options.duration ?? DEFAULT_DURATION,
      };
      setToasts((prev) => [...prev, item].slice(-max));
      if (item.duration > 0) {
        timers.current.set(
          id,
          setTimeout(() => dismiss(id), item.duration),
        );
      }
      return id;
    },
    [dismiss, max],
  );

  useEffect(() => {
    const pending = timers.current;
    return () => {
      pending.forEach((timer) => clearTimeout(timer));
      pending.clear();
    };
  }, []);

  const api = useMemo<ToastApi>(() => ({ toasts, toast, dismiss }), [toasts, toast, dismiss]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        aria-live="polite"
        aria-atomic="false"
        className="pointer-events-none fixed top-3 right-3 z-[100] flex max-h-[calc(100vh-1.5rem)] w-80 flex-col gap-2"
      >
        {toasts.map((item) => (
          <div
            key={item.id}
            role="status"
            className="pointer-events-auto flex items-start gap-2 rounded-ctl border border-line bg-surface p-2.5 font-sans text-ctl text-t1 shadow-lg"
          >
            <ToastIcon variant={item.variant} />
            <div className="min-w-0 flex-1">
              <div className="font-medium break-words">{item.title}</div>
              {item.description ? (
                <div className="mt-0.5 text-note break-words text-t2">{item.description}</div>
              ) : null}
            </div>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => dismiss(item.id)}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm bg-transparent p-0 text-t3 hover:bg-surface-2 hover:text-t1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const context = useContext(ToastContext);
  if (!context) throw new Error('useToast() 必须在 <ToastProvider> 内使用');
  return context;
}
