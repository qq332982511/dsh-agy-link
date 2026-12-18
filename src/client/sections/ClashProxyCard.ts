// Built-in Clash / Mihomo proxy control card for dsh-agy-link settings.
// Lets users paste a Clash subscription URL, fetch nodes, toggle local proxy
// routing (which covers all agy outbound requests + Google OAuth), switch nodes
// live, and measure node latency without leaving DSH.
import { CLASH_AUTO_GROUP, defaultClashPublicView, type ClashNodeInfo, type ClashPublicView, type ClashSubscriptionInfo } from '../../common/clash.ts';
import { postJson } from '../api.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { uiIcon } from '../icons.ts';
import { h, useEffect, useState } from '../react.ts';
import { useAgyStatus } from '../status.ts';
import { S } from '../styles.ts';
import { Button } from '../ui/Button.ts';
import { Row, rowCaption } from '../ui/Row.ts';
import { segGroup } from '../ui/SegGroup.ts';
import { Select } from '../ui/Select.ts';
import { Spinner } from '../ui/Spinner.ts';
import type { ToastType } from '../ui/Toast.ts';

export interface ClashProxyCardProps {
	t: Translator;
	clash?: ClashPublicView | undefined;
	showToast: (text: string, type?: ToastType) => void;
}

const CLASH_ACTION_TIMEOUT_MS = 185_000;

function formatBytesGiB(bytes: number): string {
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatSubSummary(t: Translator, info: ClashSubscriptionInfo | null, nodeCount: number): string {
	const parts: string[] = [];
	if (typeof info?.total === 'number' && info.total > 0) {
		const used = (info.upload ?? 0) + (info.download ?? 0);
		parts.push(`${formatBytesGiB(used)} / ${formatBytesGiB(info.total)}`);
	}
	if (typeof info?.expire === 'number' && info.expire > 0) {
		const d = new Date(info.expire * 1000);
		if (!Number.isNaN(d.getTime())) {
			const yyyy = d.getFullYear();
			const mm = String(d.getMonth() + 1).padStart(2, '0');
			const dd = String(d.getDate()).padStart(2, '0');
			parts.push(`${yyyy}-${mm}-${dd}`);
		}
	}
	if (parts.length === 0) return '';
	return t('clash.subUsage', { summary: parts.join(' · '), count: nodeCount });
}

function formatNodeOptionLabel(node: ClashNodeInfo): string {
	const meta: string[] = [];
	if (node.type && node.type !== 'Proxy') meta.push(node.type);
	if (typeof node.delay === 'number' && node.delay > 0) meta.push(`${node.delay}ms`);
	else if (node.delay === null) meta.push('timeout');
	return meta.length > 0 ? `${node.name} [${meta.join(' · ')}]` : node.name;
}

function statusPillStyle(state: ClashPublicView['state']): { color: string; bg: string; border: string } {
	if (state === 'running') {
		return { color: '#10b981', bg: 'rgba(16, 185, 129, 0.12)', border: 'rgba(16, 185, 129, 0.4)' };
	}
	if (state === 'starting') {
		return { color: '#f59e0b', bg: 'rgba(245, 158, 11, 0.14)', border: 'rgba(245, 158, 11, 0.4)' };
	}
	if (state === 'error') {
		return { color: '#ef4444', bg: 'rgba(239, 68, 68, 0.12)', border: 'rgba(239, 68, 68, 0.4)' };
	}
	return { color: 'var(--agy-text-secondary)', bg: 'var(--agy-bg-subbox)', border: 'var(--agy-border-box)' };
}

type RunClashAction = (
	action: string,
	payload: Record<string, unknown>,
	successMsg?: string,
) => Promise<ClashPublicView | null>;

function renderToggleRow(opts: {
	t: Translator;
	view: ClashPublicView;
	subDraft: string;
	setSubDraft: (v: string) => void;
	busy: boolean;
	busyAction: string | null;
	runAction: RunClashAction;
}): unknown {
	const { t, view, subDraft, setSubDraft, busy, busyAction, runAction } = opts;
	const stateLabel = view.state === 'running'
		? t('clash.statusRunning')
		: view.state === 'starting'
			? t('clash.statusStarting')
			: view.state === 'error'
				? t('clash.statusError')
				: t('clash.statusStopped');
	const pill = statusPillStyle(view.state);
	return h(Row, {
		key: 'clash-toggle',
		style: { gap: '8px 10px', flexWrap: 'wrap' },
		left: rowCaption(t('section.clashProxy'), t('clash.desc')),
		right: h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
			h('span', {
				style: {
					...S.badgeTag,
					color: pill.color,
					background: pill.bg,
					border: `1px solid ${pill.border}`,
					fontSize: '10.5px',
					fontWeight: 700,
				},
			}, stateLabel),
			view.proxyUrl
				? h('span', { style: { ...S.badgeTag, fontFamily: 'monospace', fontSize: '10.5px' } }, view.proxyUrl)
				: null,
			segGroup([
				h(Button, {
					key: 'on',
					variant: view.enabled ? 'segActive' : 'seg',
					disabled: busy || (!view.subscriptionConfigured && !subDraft.trim()),
					onClick: async () => {
						if (!view.subscriptionConfigured && subDraft.trim()) {
							const saved = await runAction('save-subscription', { subscriptionUrl: subDraft.trim() });
							if (!saved) return;
							setSubDraft('');
						}
						await runAction('toggle', { enabled: true }, t('clash.enabledToast'));
					},
				}, busyAction === 'toggle' && !view.enabled ? Spinner() : t('config.on')),
				h(Button, {
					key: 'off',
					variant: !view.enabled ? 'segActive' : 'seg',
					disabled: busy,
					onClick: () => void runAction('toggle', { enabled: false }, t('clash.disabledToast')),
				}, t('config.off')),
			]),
		),
	});
}

function renderSubscriptionRow(opts: {
	t: Translator;
	view: ClashPublicView;
	subDraft: string;
	setSubDraft: (v: string) => void;
	busy: boolean;
	busyAction: string | null;
	runAction: RunClashAction;
}): unknown {
	const { t, view, subDraft, setSubDraft, busy, busyAction, runAction } = opts;
	const usageSummary = formatSubSummary(t, view.subscriptionInfo, view.nodes.length);
	return h(Row, {
		key: 'clash-sub',
		style: { gap: '8px 10px', flexWrap: 'wrap' },
		left: rowCaption(
			t('clash.subUrlLabel'),
			usageSummary || (view.subscriptionConfigured ? view.subscriptionMasked : t('clash.coreMissingHint')),
		),
		right: h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', maxWidth: '100%' } },
			h('input', {
				style: { ...S.input, width: '240px', maxWidth: '100%', padding: '3px 8px', fontSize: '11.5px' },
				value: subDraft,
				placeholder: view.subscriptionConfigured ? view.subscriptionMasked : t('clash.subUrlPlaceholder'),
				'aria-label': t('clash.subUrlLabel'),
				disabled: busy,
				onChange: (e: { target?: { value?: string } }) => setSubDraft(e?.target?.value ?? ''),
			}),
			h(Button, {
				variant: 'primary',
				size: 'sm',
				className: 'agy-btn',
				disabled: busy || (!subDraft.trim() && !view.subscriptionConfigured),
				onClick: async () => {
					const payload = subDraft.trim() ? { subscriptionUrl: subDraft.trim() } : {};
					const updated = await runAction(
						subDraft.trim() ? 'save-subscription' : 'refresh-subscription',
						payload,
						t('clash.subSaved'),
					);
					if (updated) setSubDraft('');
				},
			}, ...(busyAction === 'save-subscription' || busyAction === 'refresh-subscription'
				? [Spinner(), t('clash.fetching')]
				: [subDraft.trim() || !view.subscriptionConfigured ? t('clash.fetchSub') : t('clash.updateSub')])),
			view.subscriptionConfigured ? h(Button, {
				variant: 'default',
				size: 'sm',
				className: 'agy-btn',
				disabled: busy,
				onClick: () => void runAction('clear', {}, t('clash.cleared')).then(() => setSubDraft('')),
			}, t('clash.clear')) : null,
		),
	});
}

function renderNodeRow(opts: {
	t: Translator;
	view: ClashPublicView;
	busy: boolean;
	busyAction: string | null;
	runAction: RunClashAction;
}): unknown {
	const { t, view, busy, busyAction, runAction } = opts;
	if (!view.subscriptionConfigured) return null;
	const nodeOptions: Array<{ value: string; label: string }> = [
		{
			value: CLASH_AUTO_GROUP,
			label: view.selectedNode === CLASH_AUTO_GROUP && view.activeNode && view.activeNode !== CLASH_AUTO_GROUP
				? `${t('clash.nodeAuto')} (${view.activeNode})`
				: t('clash.nodeAuto'),
		},
		...view.nodes.map((n) => ({ value: n.name, label: formatNodeOptionLabel(n) })),
	];
	if (view.selectedNode && !nodeOptions.some((o) => o.value === view.selectedNode)) {
		nodeOptions.push({ value: view.selectedNode, label: view.selectedNode });
	}
	return h(Row, {
		key: 'clash-node',
		style: { gap: '8px 10px', flexWrap: 'wrap' },
		left: rowCaption(t('clash.nodeLabel'), t('clash.nodeDesc', { count: view.nodes.length })),
		right: h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', maxWidth: '100%' } },
			h(Select, {
				value: view.selectedNode || CLASH_AUTO_GROUP,
				ariaLabel: t('clash.nodeLabel'),
				style: { minWidth: '190px', maxWidth: '280px' },
				disabled: busy,
				onChange: (e: { target?: { value?: string } }) => {
					const next = e?.target?.value ?? '';
					if (next && next !== view.selectedNode) {
						void runAction('select-node', { node: next }, t('clash.nodeSwitched'));
					}
				},
				options: nodeOptions,
			}),
			h(Button, {
				variant: 'default',
				size: 'sm',
				className: 'agy-btn',
				disabled: busy || view.state !== 'running',
				onClick: () => void runAction('test-delay', {}, t('clash.delayTested')),
			}, ...(busyAction === 'test-delay'
				? [Spinner(), t('clash.testing')]
				: [uiIcon('zap', 11), ` ${t('clash.testDelay')}`])),
		),
	});
}

export function ClashProxyCard(props: ClashProxyCardProps): unknown {
	const { t, showToast } = props;
	const { refresh } = useAgyStatus();
	const [view, setView] = useState<ClashPublicView>(() => props.clash ?? defaultClashPublicView());
	const [subDraft, setSubDraft] = useState<string>('');
	const [busyAction, setBusyAction] = useState<string | null>(null);

	useEffect(() => {
		if (props.clash) setView(props.clash);
	}, [props.clash]);

	const runAction: RunClashAction = async (action, payload, successMsg) => {
		setBusyAction(action);
		try {
			const res = await postJson('/plugins/agy-link/clash', { action, ...payload }, CLASH_ACTION_TIMEOUT_MS);
			if (res?.clash) setView(res.clash as ClashPublicView);
			if (!res || res.ok !== true) {
				const errText = typeof res?.error === 'string' && res.error ? res.error : t('clash.actionFailed');
				showToast(errText, 'error');
				return null;
			}
			if (successMsg) showToast(successMsg, 'success');
			void refresh();
			return (res.clash as ClashPublicView) ?? null;
		} finally {
			setBusyAction(null);
		}
	};

	const busy = busyAction !== null;
	return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
		renderToggleRow({ t, view, subDraft, setSubDraft, busy, busyAction, runAction }),
		renderSubscriptionRow({ t, view, subDraft, setSubDraft, busy, busyAction, runAction }),
		renderNodeRow({ t, view, busy, busyAction, runAction }),
		view.lastError ? h('div', {
			style: {
				fontSize: '11px',
				color: '#ef4444',
				background: 'rgba(239, 68, 68, 0.08)',
				border: '1px solid rgba(239, 68, 68, 0.25)',
				borderRadius: '6px',
				padding: '5px 8px',
				wordBreak: 'break-word',
			},
		}, view.lastError) : null,
	);
}

/** Compact one-line Clash status bar for the Accounts tab so users can jump to/toggle proxy before OAuth login. */
export function renderClashQuickBanner(opts: {
	t: Translator;
	clash?: ClashPublicView | undefined;
	onManage: () => void;
}): unknown {
	const { t, clash, onManage } = opts;
	const active = clash?.enabled === true && clash.state === 'running';
	const text = active
		? t('clash.quickBannerActive', { node: clash.activeNode || clash.selectedNode || CLASH_AUTO_GROUP, url: clash.proxyUrl ?? '' })
		: t('clash.quickBannerOff');
	return h('div', {
		style: {
			display: 'flex',
			alignItems: 'center',
			justifyContent: 'space-between',
			gap: '8px',
			flexWrap: 'wrap',
			padding: '6px 10px',
			borderRadius: '7px',
			border: `1px solid ${active ? 'rgba(16, 185, 129, 0.35)' : 'var(--agy-border-box)'}`,
			background: active ? 'rgba(16, 185, 129, 0.07)' : 'var(--agy-bg-subbox)',
			fontSize: '11.5px',
		},
	},
		h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, color: 'var(--agy-text-primary)' } },
			h('span', {
				style: {
					width: '7px',
					height: '7px',
					borderRadius: '50%',
					background: active ? '#10b981' : 'var(--agy-text-tertiary)',
					flexShrink: 0,
				},
			}),
			h('span', { style: { fontWeight: 600 } }, t('section.clashProxy')),
			h('span', { style: { color: 'var(--agy-text-secondary)', wordBreak: 'break-word' } }, text),
		),
		h(Button, {
			variant: 'default',
			size: 'sm',
			className: 'agy-btn',
			style: { height: '22px', padding: '1px 8px', fontSize: '11px', flexShrink: 0 },
			onClick: onManage,
		}, t('clash.manage')),
	);
}
