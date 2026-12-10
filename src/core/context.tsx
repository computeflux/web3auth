/**
 * React context for the self-built Web3Auth replacement.
 *
 * Provides identical hook API surface as @web3auth/modal/react:
 * - useWeb3Auth()
 * - useWeb3AuthConnect()
 * - useWeb3AuthDisconnect()
 * - useWeb3AuthUser()
 * - useFunding()
 * - useWalletUI()
 * - useWalletServicesPlugin()
 */

import {
    computeResponse,
    computeResponseCached,
    clearCachedKey,
} from "./txPassword";
import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from "react";
import EthereumProvider from "@walletconnect/ethereum-provider";
import { AuthClient } from "./auth";
import { RemoteWalletEngine } from "./wallet";
import { verifySession } from "./session";
import { LoginModal } from "../components/LoginModal";
import WalletUIModal from "../components/WalletUIModal";
import TopUpModal from "../components/TopUpModal";
import ConfirmTxModal from "../components/ConfirmTxModal";
import ConfirmSignModal from "../components/ConfirmSignModal";
import { Web3AuthI18nProvider } from "./i18n";
import type { Locale } from "./i18n";
import type {
    CustomChainConfig,
    IEIP1193Provider,
    Web3AuthContextConfig,
    Web3AuthUserInfo,
} from "./types";

type InjectedProviderLike = IEIP1193Provider & {
    isMetaMask?: boolean;
    isCoinbaseWallet?: boolean;
    isRabby?: boolean;
    isOkxWallet?: boolean;
    isOKExWallet?: boolean;
    isBitkeep?: boolean;
    isBitKeep?: boolean;
    isTokenPocket?: boolean;
    isTrust?: boolean;
    isImToken?: boolean;
    isMathWallet?: boolean;
    isSafe?: boolean;
    isSubWallet?: boolean;
    isSubwallet?: boolean;
    isTalisman?: boolean;
    __walletName?: string;
    name?: string;
    providerMap?: Record<string, boolean>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [k: string]: any;
    providers?: InjectedProviderLike[];
};

type WalletKey =
    | "metamask"
    | "coinbase"
    | "rabby"
    | "okx"
    | "bitget"
    | "tokenpocket"
    | "trust"
    | "safe"
    | "ledger"
    | "imtoken"
    | "mathwallet"
    | "subwallet"
    | "talisman"
    | "walletconnect";

function getInjectedCandidates(): InjectedProviderLike[] {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const candidates: InjectedProviderLike[] = [];
    const eth = (globalThis as any)?.ethereum as
        InjectedProviderLike | undefined;
    if (eth) {
        candidates.push(
            ...(Array.isArray(eth.providers) ? eth.providers : [eth]),
        );
    }

    // SubWallet 在非默认钱包时可能不会出现在 window.ethereum.providers 中，
    // 但它常以 window.subWallet 单独暴露 EVM provider。
    const subWallet = (window as any).SubWallet as
        InjectedProviderLike | undefined;
    if (subWallet) {
        candidates.push(subWallet);
    }

    // Talisman 的 EVM provider 常以 window.talismanEth 单独暴露
    const talismanEth = (window as any).talismanEth as
        InjectedProviderLike | undefined;
    if (talismanEth) {
        candidates.push(talismanEth);
    }

    return candidates;
}

/**
 * 判断 EIP-1193 错误是否为用户主动拒绝（4001 / 5001）或取消授权。
 * 仅拦截用户拒绝；钱包不支持该方法（如 -32601）等错误不在此列，仍可继续走 eth_requestAccounts。
 */
function isUserRejection(e: unknown): boolean {
    const err = e as { code?: number | string; message?: string } | undefined;
    if (!err) return false;
    const code = String(err.code ?? "");
    if (code === "4001" || code === "5001") return true;
    const msg = (err.message ?? "").toLowerCase();
    return (
        msg.includes("user rejected") ||
        msg.includes("user denied") ||
        msg.includes("user cancelled") ||
        msg.includes("user canceled") ||
        msg.includes("denied by user") ||
        msg.includes("rejected by user") ||
        msg.includes("request rejected") ||
        msg.includes("permission denied")
    );
}

function detectInjectedWallets(): Partial<Record<WalletKey, boolean>> {
    const candidates = getInjectedCandidates();
    const anyInjected = candidates.length > 0;
    if (!anyInjected) return {};

    const has = (pred: (p: InjectedProviderLike) => boolean) =>
        candidates.some((p) => {
            try {
                return Boolean(pred(p));
            } catch {
                return false;
            }
        });

    // 注：各钱包 injected 标记并不完全统一，这里覆盖常见情况，未知则返回 false
    return {
        metamask: has((p) => p?.isMetaMask === true),
        coinbase: has((p) => p?.isCoinbaseWallet === true),
        rabby: has((p) => p?.isRabby === true),
        okx: has((p) => p?.isOkxWallet === true || p?.isOKExWallet === true),
        bitget: has((p) => p?.isBitkeep === true || p?.isBitKeep === true),
        tokenpocket: has((p) => p?.isTokenPocket === true),
        trust: has((p) => p?.isTrust === true),
        imtoken: has((p) => p?.isImToken === true),
        mathwallet: has((p) => p?.isMathWallet === true),
        subwallet:
            has(
                (p) =>
                    p?.isSubWallet === true ||
                    p?.isSubwallet === true ||
                    p?.__walletName === "SubWallet" ||
                    p?.name === "SubWallet" ||
                    p === (globalThis as any)?.subWallet,
            ) || Boolean((globalThis as any)?.injectedWeb3?.subwallet),
        talisman:
            has(
                (p) =>
                    p?.isTalisman === true ||
                    p?.__walletName === "Talisman" ||
                    p?.name === "Talisman" ||
                    p === (window as any)?.talismanEth,
            ) ||
            Boolean((window as any)?.talisman || (window as any)?.talismanEth),
        safe: has((p) => p?.isSafe === true),
    };
}

// ---------------------------------------------------------------------------
// Context value shape
// ---------------------------------------------------------------------------

export interface Web3AuthContextValue {
    // --- Auth state ---
    isInitialized: boolean;
    isConnected: boolean;
    isConnecting: boolean;
    provider: IEIP1193Provider | null;
    userInfo: Web3AuthUserInfo | null;
    chainId: string | null;
    address: string | null;
    connectorName: string | null;
    connectError: Error | null;
    isDisconnecting: boolean;

    // --- Actions ---
    /** Open the login modal / start email OTP flow */
    connect: () => Promise<void>;
    /** Disconnect and clear all state */
    disconnect: () => Promise<void>;
    /** Switch to a different chain */
    switchChain: (params: { chainId: string }) => Promise<void>;

    // --- Funding / Wallet UI (stubs matching @web3auth API) ---
    /** Open the "add funds" / funding UI */
    showFunding: () => Promise<void>;
    /** Open the embedded wallet UI */
    showWalletUI: () => Promise<void>;
    /** Whether wallet services plugin is ready */
    walletServicesReady: boolean;

    // --- Internals (exposed for backwards compat) ---
    web3Auth: {
        connectedConnectorName?: string | null;
        switchChain?: (params: { chainId: string }) => Promise<void>;
    } | null;
}

const Web3AuthContext = createContext<Web3AuthContextValue | null>(null);

// ---------------------------------------------------------------------------
// Provider component
// ---------------------------------------------------------------------------

export interface Web3AuthProviderProps {
    config: Web3AuthContextConfig;
    children: ReactNode;
    locale?: Locale;
}

export function Web3AuthProvider({
    config,
    children,
    locale,
}: Web3AuthProviderProps) {
    const {
        clientId,
        web3AuthNetwork,
        chains,
        defaultChainId,
        authBackendUrl,
        uiConfig,
    } = config.web3AuthOptions;

    // -- Auth state --
    const [isInitialized, setIsInitialized] = useState(false);
    const [isConnected, setIsConnected] = useState(false);
    const [isConnecting, setIsConnecting] = useState(false);
    const [provider, setProvider] = useState<IEIP1193Provider | null>(null);
    const [userInfo, setUserInfo] = useState<Web3AuthUserInfo | null>(null);
    const [chainId, setChainId] = useState<string | null>(null);
    const [address, setAddress] = useState<string | null>(null);
    const [connectorName, setConnectorName] = useState<string | null>(null);
    const [connectError, setConnectError] = useState<Error | null>(null);
    const [isDisconnecting, setIsDisconnecting] = useState(false);

    // -- Persistent services (refs to survive re-renders) --
    const authRef = useRef<AuthClient | null>(null);
    const walletRef = useRef<RemoteWalletEngine | null>(null);
    const providerRef = useRef<IEIP1193Provider | null>(null);
    const wcProviderRef = useRef<IEIP1193Provider | null>(null);
    const addressRef = useRef<string | null>(null);
    const lastWalletRef = useRef<string | null>(null);
    const accountsChangedHandlerRef = useRef<
        ((accounts: unknown) => void) | null
    >(null);

    // Keep refs in sync with config
    const configRef = useRef(config);
    configRef.current = config;

    // Initialise auth client once
    if (!authRef.current) {
        authRef.current = new AuthClient({
            backendUrl: authBackendUrl,
            clientId,
            network: web3AuthNetwork,
            googleClientId: config.web3AuthOptions.googleClientId,
            googleRedirectUri: config.web3AuthOptions.googleRedirectUri,
            githubClientId: config.web3AuthOptions.githubClientId,
            githubRedirectUri: config.web3AuthOptions.githubRedirectUri,
            twitterClientId: config.web3AuthOptions.twitterClientId,
            twitterRedirectUri: config.web3AuthOptions.twitterRedirectUri,
        });
    }

    // Build RPC target map from chain configs
    const rpcTargets = useMemo(() => {
        const map: Record<string, string> = {};
        for (const c of chains) {
            map[c.chainId] = c.rpcTarget;
        }
        return map;
    }, [chains]);

    const wcChainIdsDec = useMemo(() => {
        const ids = chains
            .map((c) => {
                const v = c.chainId?.toLowerCase()?.startsWith("0x")
                    ? parseInt(c.chainId, 16)
                    : Number.NaN;
                return Number.isFinite(v) ? v : null;
            })
            .filter((x): x is number => typeof x === "number");
        return Array.from(new Set(ids));
    }, [chains]);

    const wcRpcMap = useMemo(() => {
        const map: Record<number, string> = {};
        for (const c of chains) {
            const id = c.chainId?.toLowerCase()?.startsWith("0x")
                ? parseInt(c.chainId, 16)
                : Number.NaN;
            if (!Number.isFinite(id)) continue;
            if (c.rpcTarget) map[id] = c.rpcTarget;
        }
        return map;
    }, [chains]);

    const _defaultChainId = defaultChainId ?? chains[0]?.chainId ?? "0x1";

    // -- Session restoration on mount --
    useEffect(() => {
        const session = authRef.current?.restoreSession();
        if (session && authBackendUrl) {
            setUserInfo(session.userInfo || null);
            // Re-initialise remote wallet from session
            const wallet = new RemoteWalletEngine({
                backendUrl: authBackendUrl,
                token: session.token,
                address: session.address as `0x${string}`,
                rpcTargets,
                defaultChainId: _defaultChainId,
                explorerUrl: configRef.current.web3AuthOptions.explorerUrl,
                theme: uiConfig?.mode,
                onBeforeSend,
                onBeforeSign,
            });
            walletRef.current = wallet;
            setProvider(wallet.provider);
            setAddress(wallet.addr);
            setChainId(wallet.chain);
            setIsConnected(true);
            setConnectorName(session.userInfo?.typeOfLogin || "auth");
            return;
        }
        if (session) {
            // Mock mode: restore user info without a wallet engine
            setUserInfo(session.userInfo || null);
            setAddress(session.address);
            setChainId(_defaultChainId);
            setIsConnected(true);
            setConnectorName(session.userInfo?.typeOfLogin || "auth");
            return;
        }

        // Restore injected wallet / WalletConnect session
        try {
            const raw = localStorage.getItem("web3auth:wallet_session");
            if (!raw) return;
            const ws = JSON.parse(raw) as {
                connectorName: string;
                address: string;
                chainId: string;
            };
            if (!ws?.connectorName || !ws?.address) return;

            if (ws.connectorName === "walletconnect") {
                // WalletConnect: async re-init
                void (async () => {
                    const cfg = configRef.current.web3AuthOptions.walletConnect;
                    if (!cfg?.projectId) return;
                    if (wcChainIdsDec.length === 0) return;
                    try {
                        const wc = await EthereumProvider.init({
                            projectId: cfg.projectId,
                            chains: wcChainIdsDec,
                            optionalChains: wcChainIdsDec as unknown as [
                                number,
                                ...number[],
                            ],
                            rpcMap: wcRpcMap,
                            showQrModal: false,
                            metadata: cfg.metadata
                                ? {
                                      name: cfg.metadata.name,
                                      description:
                                          cfg.metadata.description ?? "",
                                      url: cfg.metadata.url,
                                      icons: cfg.metadata.icons,
                                  }
                                : undefined,
                        });
                        await (wc as any).enable?.();
                        const chain = (await (wc as any).request({
                            method: "eth_chainId",
                        })) as string;
                        const accounts = (await (wc as any).request({
                            method: "eth_accounts",
                        })) as string[];
                        const a = accounts?.[0];
                        if (!a) return;
                        wcProviderRef.current =
                            wc as unknown as IEIP1193Provider;
                        providerRef.current = wc as unknown as IEIP1193Provider;
                        setProvider(wc as unknown as IEIP1193Provider);
                        setAddress(a);
                        setChainId(chain);
                        setIsConnected(true);
                        setConnectorName("walletconnect");
                        setConnectError(null);
                        // Update persisted session with fresh chain/address
                        localStorage.setItem(
                            "web3auth:wallet_session",
                            JSON.stringify({
                                connectorName: "walletconnect",
                                address: a,
                                chainId: chain,
                            }),
                        );
                    } catch {
                        localStorage.removeItem("web3auth:wallet_session");
                    }
                })();
                return;
            }

            // Injected wallet: re-attach provider if still available
            const eth = (globalThis as any)?.ethereum as
                InjectedProviderLike | undefined;
            if (!eth) {
                localStorage.removeItem("web3auth:wallet_session");
                return;
            }
            const candidates = Array.isArray(eth.providers)
                ? eth.providers
                : [eth];
            let picked: InjectedProviderLike | undefined;
            if (ws.connectorName === "metamask") {
                picked = candidates.find((p) => p?.isMetaMask);
            } else if (ws.connectorName === "coinbase") {
                picked = candidates.find((p) => p?.isCoinbaseWallet);
            } else if (ws.connectorName === "rabby") {
                picked = candidates.find((p) => p?.isRabby);
            } else if (ws.connectorName === "okx") {
                picked = candidates.find(
                    (p) => p?.isOkxWallet || p?.isOKExWallet,
                );
            } else if (ws.connectorName === "bitget") {
                picked = candidates.find((p) => p?.isBitkeep || p?.isBitKeep);
            } else if (ws.connectorName === "tokenpocket") {
                picked = candidates.find((p) => p?.isTokenPocket);
            } else if (ws.connectorName === "trust") {
                picked = candidates.find((p) => p?.isTrust);
            } else if (ws.connectorName === "imtoken") {
                picked = candidates.find((p) => p?.isImToken);
            } else if (ws.connectorName === "mathwallet") {
                picked = candidates.find((p) => p?.isMathWallet);
            } else if (ws.connectorName === "safe") {
                picked = candidates.find((p) => p?.isSafe);
            } else {
                picked = candidates[0];
            }
            if (!picked) {
                localStorage.removeItem("web3auth:wallet_session");
                return;
            }
            providerRef.current = picked;
            setProvider(picked);
            setAddress(ws.address);
            setChainId(ws.chainId);
            setIsConnected(true);
            setConnectorName(ws.connectorName);
            lastWalletRef.current = ws.connectorName;
            setConnectError(null);
        } catch {
            localStorage.removeItem("web3auth:wallet_session");
        }
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    // Mark initialization complete after session restoration attempt
    useEffect(() => {
        setIsInitialized(true);
    }, []);
    const [showLoginModal, setShowLoginModal] = useState(false);
    const [showWalletUIModal, setShowWalletUIModal] = useState(false);
    const [showTopUpModal, setShowTopUpModal] = useState(false);
    const [showTxConfirm, setShowTxConfirm] = useState(false);
    const [confirmTx, setConfirmTx] = useState<Record<string, unknown> | null>(
        null,
    );
    const txConfirmResolve = useRef<((ok: boolean) => void) | null>(null);
    const passwordHashRef = useRef<string>("");
    const signTokenRef = useRef<string>("");
    const signTokenExpRef = useRef<number>(0);
    const [chainMeta, setChainMeta] = useState<{
        name: string;
        symbol: string;
    } | null>(null);
    const [estimatedFee, setEstimatedFee] = useState<string>("");
    const [walletInstalled, setWalletInstalled] = useState<
        Partial<Record<WalletKey, boolean>>
    >({});

    // 签名确认状态
    const [showSignConfirm, setShowSignConfirm] = useState(false);
    const [signMessage, setSignMessage] = useState<string>("");
    const signConfirmResolve = useRef<((ok: boolean) => void) | null>(null);

    // 获取 signToken（challenge-response 验证）
    const acquireSignToken = useCallback(
        async (reason: "tx" | "sign"): Promise<string | null> => {
            // 检查缓存是否有效（提前 10s 刷新）
            const now = Date.now();
            if (signTokenRef.current && now < signTokenExpRef.current - 10000) {
                return signTokenRef.current;
            }

            if (!authBackendUrl || !walletRef.current) return null;

            try {
                // 1. 获取 challenge
                const chalQuery = `query($token:String!){getChallenge(token:$token){status challenge salt expiresAt error}}`;
                const chalRes = await fetch(`${authBackendUrl}/gql`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        query: chalQuery,
                        variables: { token: walletRef.current.token },
                    }),
                });
                const chalJson = await chalRes.json();
                const challengeResult = chalJson.data?.getChallenge;
                if (
                    chalJson.errors ||
                    !challengeResult ||
                    challengeResult.status !== "success"
                ) {
                    const errMsg =
                        challengeResult?.error ||
                        chalJson.errors?.[0]?.message ||
                        "unknown";
                    // 密码未设置也由弹窗自己检测处理
                    console.error("[web3auth] getChallenge failed:", chalJson);
                    return null;
                }
                const { challenge, salt } = challengeResult;

                // 2. 计算 response
                let response: string;
                const cached = await computeResponseCached(challenge);
                if (cached) {
                    response = cached;
                } else {
                    // 弹窗让用户输入密码
                    if (reason === "tx") {
                        txConfirmResolve.current = (ok: boolean) => {
                            if (!ok) {
                                txConfirmResolve.current = null;
                            }
                        };
                    } else {
                        signConfirmResolve.current = (ok: boolean) => {
                            if (!ok) {
                                signConfirmResolve.current = null;
                            }
                        };
                    }
                    // 等待用户输入密码并计算 response
                    // 实际上这里需要更复杂的异步流程
                    // 简化：直接返回 null，由弹窗回调处理
                    return null;
                }

                // 3. 验证 response
                const verifyQuery = `mutation($token:String!,$challenge:String!,$response:String!){verifyResponse(token:$token,challenge:$challenge,response:$response){status signToken expiresAt error}}`;
                const verifyRes = await fetch(`${authBackendUrl}/gql`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        query: verifyQuery,
                        variables: {
                            token: walletRef.current.token,
                            challenge,
                            response,
                        },
                    }),
                });
                const verifyJson = await verifyRes.json();
                if (
                    verifyJson.errors ||
                    verifyJson.data?.verifyResponse?.status !== "ok"
                ) {
                    console.error(
                        "[web3auth] verifyResponse failed:",
                        verifyJson,
                    );
                    return null;
                }

                const { signToken, expiresAt } = verifyJson.data.verifyResponse;
                signTokenRef.current = signToken;
                signTokenExpRef.current = new Date(expiresAt).getTime();
                return signToken;
            } catch (err) {
                console.error("[web3auth] acquireSignToken error:", err);
                return null;
            }
        },
        [authBackendUrl],
    );

    // 交易确认回调
    const onBeforeSend = useCallback(
        (tx: Record<string, unknown>) =>
            new Promise<boolean>(async (resolve) => {
                // 预获取网络信息
                try {
                    const chains =
                        configRef.current.web3AuthOptions.chains ?? [];
                    const chain = chains.find((c) => c.chainId === chainId);
                    const ticker = chain?.ticker || "";
                    if (chain) {
                        setChainMeta({
                            name: chain.displayName || "Unknown",
                            symbol: ticker,
                        });
                    }
                    if (walletRef.current) {
                        // wallet.ts 在调用 onBeforeSend 前已把估算好的 gas/gasPrice 写回 tx，
                        // 这里读取的即实际发送值（缺失时兜底请求 eth_gasPrice + intrinsic）
                        const gas = tx.gas
                            ? BigInt(tx.gas as string)
                            : 21000n;
                        const gp = tx.gasPrice
                            ? BigInt(tx.gasPrice as string)
                            : BigInt(
                                  (await walletRef.current.provider.request({
                                      method: "eth_gasPrice",
                                      params: [],
                                  })) as string,
                              );
                        const feeWei = gp * gas;
                        const fee = Number(feeWei) / 1e18;
                        setEstimatedFee(`${fee.toFixed(6)} ${ticker}`);
                    }
                } catch {
                    setChainMeta(null);
                    setEstimatedFee("");
                }

                // 获取 signToken（弹窗自己完成 challenge-response）
                const st = await acquireSignToken("tx");
                txConfirmResolve.current = (ok: boolean) => {
                    resolve(ok);
                };

                // 计算发送金额
                try {
                    const v = BigInt((tx.value as string) || "0");
                    if (v > 0n) {
                        const chain =
                            configRef.current.web3AuthOptions.chains?.find(
                                (c) => c.chainId === chainId,
                            );
                        const decimals = chain?.decimals ?? 18;
                        const amount = Number(v) / 10 ** decimals;
                        (tx as any).amount = `${amount.toFixed(6)}`;
                    }
                } catch {
                    /* ignore */
                }
                setConfirmTx(tx);
                setShowTxConfirm(true);
            }),
        [chainId, acquireSignToken],
    );

    const handleTxConfirm = useCallback((signToken: string) => {
        signTokenRef.current = signToken;
        if (walletRef.current) {
            walletRef.current.signToken = signToken;
        }
        txConfirmResolve.current?.(true);
        setShowTxConfirm(false);
        setConfirmTx(null);
    }, []);

    const handleTxCancel = useCallback(() => {
        txConfirmResolve.current?.(false);
        setShowTxConfirm(false);
        setConfirmTx(null);
    }, []);

    // 签名确认回调
    const onBeforeSign = useCallback(
        (msg: { message: string; from: string }) =>
            new Promise<boolean>(async (resolve) => {
                const st = await acquireSignToken("sign");
                if (!st) {
                    signConfirmResolve.current = (ok: boolean) => {
                        if (ok) {
                            // signToken 已由弹窗流程获取
                        }
                        resolve(ok);
                    };
                } else {
                    if (walletRef.current) {
                        walletRef.current.signToken = st;
                    }
                    signConfirmResolve.current = (ok: boolean) => {
                        resolve(ok);
                    };
                }
                setSignMessage(msg.message);
                setShowSignConfirm(true);
            }),
        [acquireSignToken],
    );

    const handleSignConfirm = useCallback((signToken: string) => {
        signTokenRef.current = signToken;
        if (walletRef.current) {
            walletRef.current.signToken = signToken;
        }
        signConfirmResolve.current?.(true);
        setShowSignConfirm(false);
        setSignMessage("");
    }, []);

    const handleSignCancel = useCallback(() => {
        signConfirmResolve.current?.(false);
        setShowSignConfirm(false);
        setSignMessage("");
    }, []);

    // -- Connect (login) — opens the LoginModal --
    const connect = useCallback(async () => {
        setConnectError(null);
        setWalletInstalled(detectInjectedWallets());
        setShowLoginModal(true);
    }, []);

    // -- Handlers for the LoginModal --
    const handleRequestOtp = useCallback(async (email: string) => {
        const auth = authRef.current!;
        const result = await auth.requestOtp(email);
        return result;
    }, []);

    const handleVerifyOtp = useCallback(
        async (email: string, otp: string) => {
            const auth = authRef.current!;
            const result = await auth.verifyOtp(email, otp);
            if (
                result.success &&
                result.userInfo &&
                result.address &&
                result.token
            ) {
                auth.persistSession(
                    result.userInfo,
                    result.token,
                    result.address,
                    result.refreshToken,
                );

                const wallet = new RemoteWalletEngine({
                    backendUrl: authBackendUrl!,
                    token: result.token,
                    address: result.address as `0x${string}`,
                    rpcTargets,
                    defaultChainId: _defaultChainId,
                    explorerUrl: configRef.current.web3AuthOptions.explorerUrl,
                    theme: uiConfig?.mode,
                    onBeforeSend,
                    onBeforeSign,
                });
                walletRef.current = wallet;
                providerRef.current = wallet.provider;

                setUserInfo(result.userInfo);
                setProvider(wallet.provider);
                setAddress(result.address as `0x${string}`);
                setChainId(_defaultChainId);
                setIsConnected(true);
                setConnectorName("auth");
                setConnectError(null);
                setShowLoginModal(false);
                setIsConnecting(false);
            }
            return { success: result.success, error: result.error };
        },
        [rpcTargets, _defaultChainId, authBackendUrl],
    );

    const handleSocialLogin = useCallback(
        async (provider: string, redirectUri?: string) => {
            const auth = authRef.current!;
            const result = await auth.socialLogin(provider, redirectUri);
            if (
                result.success &&
                result.userInfo &&
                result.address &&
                result.token
            ) {
                auth.persistSession(
                    result.userInfo,
                    result.token,
                    result.address,
                    result.refreshToken,
                );

                const wallet = new RemoteWalletEngine({
                    backendUrl: authBackendUrl!,
                    token: result.token,
                    address: result.address as `0x${string}`,
                    rpcTargets,
                    defaultChainId: _defaultChainId,
                    explorerUrl: configRef.current.web3AuthOptions.explorerUrl,
                    theme: uiConfig?.mode,
                    onBeforeSend,
                    onBeforeSign,
                });
                walletRef.current = wallet;
                providerRef.current = wallet.provider;

                setUserInfo(result.userInfo);
                setProvider(wallet.provider);
                setAddress(wallet.addr);
                setChainId(wallet.chain);
                setIsConnected(true);
                setConnectorName(provider);
                setConnectError(null);
                setShowLoginModal(false);
                setIsConnecting(false);
            }
            return { success: result.success, error: result.error };
        },
        [rpcTargets, _defaultChainId],
    );

    const connectInjectedWallet = useCallback(
        async (
            wallet:
                | "metamask"
                | "coinbase"
                | "rabby"
                | "okx"
                | "bitget"
                | "tokenpocket"
                | "trust"
                | "imtoken"
                | "mathwallet"
                | "subwallet"
                | "talisman"
                | "safe"
                | "injected",
        ) => {
            const candidates = getInjectedCandidates();
            if (candidates.length === 0)
                return { success: false, error: "No injected wallet found" };

            let picked: InjectedProviderLike | undefined;
            if (wallet === "metamask") {
                picked = candidates.find((p) => p?.isMetaMask);
            } else if (wallet === "coinbase") {
                picked = candidates.find((p) => p?.isCoinbaseWallet);
            } else if (wallet === "rabby") {
                picked = candidates.find((p) => p?.isRabby);
            } else if (wallet === "okx") {
                picked = candidates.find(
                    (p) => p?.isOkxWallet || p?.isOKExWallet,
                );
            } else if (wallet === "bitget") {
                // Bitget Wallet historically injected as BitKeep
                picked = candidates.find((p) => p?.isBitkeep || p?.isBitKeep);
            } else if (wallet === "tokenpocket") {
                picked = candidates.find((p) => p?.isTokenPocket);
            } else if (wallet === "trust") {
                picked = candidates.find((p) => p?.isTrust);
            } else if (wallet === "imtoken") {
                picked = candidates.find((p) => p?.isImToken);
            } else if (wallet === "mathwallet") {
                picked = candidates.find((p) => p?.isMathWallet);
            } else if (wallet === "subwallet") {
                picked = candidates.find(
                    (p) =>
                        p?.isSubWallet === true ||
                        p?.isSubwallet === true ||
                        p?.__walletName === "SubWallet" ||
                        p?.name === "SubWallet" ||
                        p === (globalThis as any)?.subWallet,
                );
            } else if (wallet === "talisman") {
                picked = candidates.find(
                    (p) =>
                        p?.isTalisman === true ||
                        p?.__walletName === "Talisman" ||
                        p?.name === "Talisman" ||
                        p === (window as any)?.talismanEth,
                );
            } else if (wallet === "safe") {
                picked = candidates.find((p) => p?.isSafe);
            } else {
                picked = candidates[0];
            }

            if (!picked)
                return {
                    success: false,
                    error: "Requested wallet not available",
                };

            try {
                const chain = (await picked.request({
                    method: "eth_chainId",
                })) as string;

                // 请求钱包权限，允许用户授权多个账户，这样后续切换账户时才能触发 accountsChanged
                try {
                    await picked.request({
                        method: "wallet_requestPermissions",
                        params: [{ eth_accounts: {} }],
                    });
                } catch (permErr) {
                    // 用户主动拒绝授权：直接失败，避免再弹出第二个 eth_requestAccounts 弹框
                    if (isUserRejection(permErr)) throw permErr;
                    // 钱包可能不支持 wallet_requestPermissions（如 -32601），忽略错误继续
                }

                const accounts = (await picked.request({
                    method: "eth_requestAccounts",
                })) as string[];
                const a = accounts?.[0];
                if (!a)
                    return { success: false, error: "No accounts returned" };

                // Auto-switch to default chain if needed
                let finalChain = chain;
                if (chain !== _defaultChainId) {
                    try {
                        await picked.request({
                            method: "wallet_switchEthereumChain",
                            params: [{ chainId: _defaultChainId }],
                        });
                        finalChain = _defaultChainId;
                    } catch (switchErr: unknown) {
                        const se = switchErr as {
                            code?: number;
                            message?: string;
                        };
                        if (se.code === 4902) {
                            const target = chains.find(
                                (c) => c.chainId === _defaultChainId,
                            );
                            if (target) {
                                await picked.request({
                                    method: "wallet_addEthereumChain",
                                    params: [
                                        {
                                            chainId: target.chainId,
                                            chainName: target.displayName,
                                            rpcUrls: target.rpcTarget
                                                ? [target.rpcTarget]
                                                : [],
                                            nativeCurrency: {
                                                name:
                                                    target.tickerName ||
                                                    target.ticker,
                                                symbol: target.ticker,
                                                decimals: target.decimals ?? 18,
                                            },
                                            blockExplorerUrls:
                                                target.blockExplorerUrl
                                                    ? [target.blockExplorerUrl]
                                                    : [],
                                        },
                                    ],
                                });
                                // Retry switch after adding
                                await picked.request({
                                    method: "wallet_switchEthereumChain",
                                    params: [{ chainId: _defaultChainId }],
                                });
                                finalChain = _defaultChainId;
                            }
                        } else {
                            throw switchErr;
                        }
                    }
                }

                providerRef.current = picked;
                setProvider(picked);
                setAddress(a);
                setChainId(finalChain);
                setConnectError(null);
                setShowLoginModal(false);
                setIsConnecting(false);
                lastWalletRef.current = wallet;
                localStorage.setItem(
                    "web3auth:wallet_session",
                    JSON.stringify({
                        connectorName:
                            wallet === "injected" ? "injected" : wallet,
                        address: a,
                        chainId: chain,
                    }),
                );

                // 获取后端 API Token（内嵌钱包在 OAuth 登录时获取，外部钱包需单独请求）
                if (authBackendUrl) {
                    try {
                        const timestamp = Math.floor(Date.now() / 1000);
                        const loginMsg = `Login to Web3Auth: ${timestamp}`;

                        const nonceRes = await fetch(`${authBackendUrl}/gql`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                                query: `mutation($address:String!){requestWalletNonce(address:$address)}`,
                                variables: { address: a },
                            }),
                        });
                        const nonceJson = await nonceRes.json();
                        const nonce = nonceJson?.data?.requestWalletNonce;
                        if (!nonce)
                            throw new Error("Failed to get wallet nonce");

                        const sig = (await picked.request({
                            method: "personal_sign",
                            params: [loginMsg + nonce, a],
                        })) as string;

                        const loginQuery = `mutation($address:String!,$signature:String!,$message:String!,$nonce:String!){loginWithWallet(address:$address,signature:$signature,message:$message,nonce:$nonce){success token refreshToken address error}}`;
                        const loginRes = await fetch(`${authBackendUrl}/gql`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                                query: loginQuery,
                                variables: {
                                    address: a,
                                    signature: sig,
                                    message: loginMsg,
                                    nonce,
                                },
                            }),
                        });
                        const loginJson = await loginRes.json();
                        const data = loginJson?.data?.loginWithWallet;
                        if (data?.success && data?.token) {
                            localStorage.setItem(
                                "web3auth:session",
                                JSON.stringify({
                                    token: data.token,
                                    refreshToken: data.refreshToken,
                                    address: data.address || a,
                                }),
                            );
                        }
                    } catch {
                        // token 获取失败不影响钱包连接
                        console.warn(
                            "[web3auth] Failed to get API token for injected wallet",
                        );
                    }
                }

                // 等后端 token 流程完成后（无论成败）再标记为已连接，
                // 避免 session health check 在 web3auth:session 写入前触发 disconnect
                setIsConnected(true);
                setConnectorName(wallet === "injected" ? "injected" : wallet);
                lastWalletRef.current = wallet;

                return { success: true };
            } catch (e) {
                const msg =
                    (e as { message?: string })?.message ??
                    "Wallet connect failed";
                return { success: false, error: msg };
            }
        },
        [],
    );

    const connectWalletConnect = useCallback(async () => {
        const cfg = configRef.current.web3AuthOptions.walletConnect;
        if (!cfg?.projectId) {
            return {
                success: false,
                error: "WalletConnect is not configured (missing projectId)",
            };
        }
        if (wcChainIdsDec.length === 0) {
            return {
                success: false,
                error: "No chains configured for WalletConnect",
            };
        }

        try {
            const wc = await EthereumProvider.init({
                projectId: cfg.projectId,
                chains: wcChainIdsDec,
                // @walletconnect/ethereum-provider typing expects a tuple with at least one item.
                // Runtime accepts plain arrays; we keep strict TS happy via cast.
                optionalChains: wcChainIdsDec as unknown as [
                    number,
                    ...number[],
                ],
                rpcMap: wcRpcMap,
                showQrModal: cfg.showQrModal !== false,
                metadata: cfg.metadata
                    ? {
                          name: cfg.metadata.name,
                          description: cfg.metadata.description ?? "",
                          url: cfg.metadata.url,
                          icons: cfg.metadata.icons,
                      }
                    : undefined,
            });

            // WalletConnect provider has connect/enable methods
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await (wc as any).connect?.();
            const chain = (await (wc as any).request({
                method: "eth_chainId",
            })) as string;
            const accounts = (await (wc as any).request({
                method: "eth_accounts",
            })) as string[];
            const a = accounts?.[0];
            if (!a) return { success: false, error: "No accounts returned" };

            wcProviderRef.current = wc as unknown as IEIP1193Provider;
            providerRef.current = wc as unknown as IEIP1193Provider;
            setProvider(wc as unknown as IEIP1193Provider);
            setAddress(a);
            setChainId(chain);
            setConnectError(null);
            setShowLoginModal(false);
            setIsConnecting(false);
            localStorage.setItem(
                "web3auth:wallet_session",
                JSON.stringify({
                    connectorName: "walletconnect",
                    address: a,
                    chainId: chain,
                }),
            );

            // 获取后端 API Token
            if (authBackendUrl) {
                try {
                    const timestamp = Math.floor(Date.now() / 1000);
                    const loginMsg = `Login to Web3Auth: ${timestamp}`;

                    const nonceRes = await fetch(`${authBackendUrl}/gql`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            query: `mutation($address:String!){requestWalletNonce(address:$address)}`,
                            variables: { address: a },
                        }),
                    });
                    const nonceJson = await nonceRes.json();
                    const nonce = nonceJson?.data?.requestWalletNonce;
                    if (!nonce) throw new Error("Failed to get wallet nonce");

                    const sig = (await (wc as any).request({
                        method: "personal_sign",
                        params: [loginMsg + nonce, a],
                    })) as string;

                    const loginQuery = `mutation($address:String!,$signature:String!,$message:String!,$nonce:String!){loginWithWallet(address:$address,signature:$signature,message:$message,nonce:$nonce){success token refreshToken address error}}`;
                    const loginRes = await fetch(`${authBackendUrl}/gql`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            query: loginQuery,
                            variables: {
                                address: a,
                                signature: sig,
                                message: loginMsg,
                                nonce,
                            },
                        }),
                    });
                    const loginJson = await loginRes.json();
                    const data = loginJson?.data?.loginWithWallet;
                    if (data?.success && data?.token) {
                        localStorage.setItem(
                            "web3auth:session",
                            JSON.stringify({
                                token: data.token,
                                refreshToken: data.refreshToken,
                                address: data.address || a,
                            }),
                        );
                    }
                } catch {
                    console.warn(
                        "[web3auth] Failed to get API token for WalletConnect",
                    );
                }
            }

            // 等后端 token 流程完成后（无论成败）再标记为已连接，
            // 避免 session health check 在 web3auth:session 写入前触发 disconnect
            setIsConnected(true);
            setConnectorName("walletconnect");

            return { success: true };
        } catch (e) {
            const msg =
                (e as { message?: string })?.message ??
                "WalletConnect connect failed";
            return { success: false, error: msg };
        }
    }, [wcChainIdsDec, wcRpcMap]);

    const handleCloseLoginModal = useCallback(() => {
        setShowLoginModal(false);
        setIsConnecting(false);
        if (!isConnected) {
            setConnectError(new Error("user closed the modal"));
        }
    }, [isConnected]);

    // -- Disconnect --
    const disconnect = useCallback(async () => {
        setIsDisconnecting(true);
        try {
            await authRef.current?.logout();
            walletRef.current?.destroy();
            walletRef.current = null;
            clearCachedKey();
            signTokenRef.current = "";
            signTokenExpRef.current = 0;
            // WalletConnect: best-effort disconnect
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                await (wcProviderRef.current as any)?.disconnect?.();
            } catch {
                // ignore
            }
            providerRef.current = null;
            wcProviderRef.current = null;
            lastWalletRef.current = null;
            localStorage.removeItem("web3auth:wallet_session");
            setProvider(null);
            setUserInfo(null);
            setAddress(null);
            setChainId(null);
            setConnectorName(null);
            setIsConnected(false);
            setConnectError(null);
        } finally {
            setIsDisconnecting(false);
        }
    }, []);

    // -- accountsChanged listener (injected wallets only) --
    useEffect(() => {
        addressRef.current = address;
    }, [address]);

    useEffect(() => {
        if (!isConnected) return;
        const p = providerRef.current as unknown as {
            on?: (ev: string, fn: (...args: unknown[]) => void) => void;
            removeListener?: (
                ev: string,
                fn: (...args: unknown[]) => void,
            ) => void;
        };
        if (!p?.on) return;

        const wallet = lastWalletRef.current;
        if (!wallet || wallet === "auth") return;

        const handleAccountsChanged = async (accounts: unknown) => {
            const accs = accounts as string[];
            if (accs.length === 0) {
                await disconnect();
                return;
            }
            const newAddr = accs[0]?.toLowerCase() ?? "";
            const currentAddr = addressRef.current?.toLowerCase() ?? "";
            if (newAddr && currentAddr && newAddr !== currentAddr) {
                await disconnect();
                if (wallet && wallet !== "injected") {
                    await connectInjectedWallet(
                        wallet as
                            | "metamask"
                            | "coinbase"
                            | "rabby"
                            | "okx"
                            | "bitget"
                            | "tokenpocket"
                            | "trust"
                            | "imtoken"
                            | "mathwallet"
                            | "safe",
                    );
                }
            }
        };

        p.on("accountsChanged", handleAccountsChanged);
        accountsChangedHandlerRef.current = handleAccountsChanged;
        return () => {
            p.removeListener?.("accountsChanged", handleAccountsChanged);
            accountsChangedHandlerRef.current = null;
        };
    }, [isConnected, disconnect, connectInjectedWallet]);

    // -- Session health check: auto-disconnect when session expires --
    // 仅在连接建立时检查一次，避免定时轮询增加后端负载
    useEffect(() => {
        if (!isConnected || !authBackendUrl) return;
        let cancelled = false;
        void (async () => {
            if (cancelled) return;
            const result = await verifySession(authBackendUrl);
            if (!result.valid && !cancelled) {
                await disconnect();
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [isConnected, authBackendUrl, disconnect]);

    // -- Switch chain --
    const switchChain = useCallback(async (params: { chainId: string }) => {
        if (walletRef.current) {
            await walletRef.current.switchChain(params.chainId);
            setChainId(params.chainId);
            return;
        }

        // injected wallet / walletConnect: use provider directly
        const p = providerRef.current ?? wcProviderRef.current;
        if (!p) {
            throw new Error("Wallet not initialized");
        }

        try {
            await p.request({
                method: "wallet_switchEthereumChain",
                params: [{ chainId: params.chainId }],
            });
        } catch (err: unknown) {
            // 钱包未添加该链（MetaMask 4902 "Unrecognized chain ID"）：
            // 从配置的 chains 里取链参数，先 wallet_addEthereumChain 再重试切换
            const code = (err as { code?: number })?.code;
            const target = (
                configRef.current.web3AuthOptions.chains ?? []
            ).find(
                (c) =>
                    String(c.chainId).toLowerCase() ===
                    String(params.chainId).toLowerCase(),
            );
            if (code !== 4902 || !target) throw err;
            await p.request({
                method: "wallet_addEthereumChain",
                params: [
                    {
                        chainId: target.chainId,
                        chainName: target.displayName,
                        rpcUrls: target.rpcTarget ? [target.rpcTarget] : [],
                        nativeCurrency: {
                            name: target.tickerName || target.ticker,
                            symbol: target.ticker,
                            decimals: target.decimals ?? 18,
                        },
                        blockExplorerUrls: target.blockExplorerUrl
                            ? [target.blockExplorerUrl]
                            : [],
                    },
                ],
            });
            await p.request({
                method: "wallet_switchEthereumChain",
                params: [{ chainId: params.chainId }],
            });
        }
        setChainId(params.chainId);
    }, []);

    // -- Funding: show TopUpModal with 3 options --
    const showFunding = useCallback(async () => {
        setShowTopUpModal(true);
    }, []);

    // -- Buy crypto: open onramp provider in new tab --
    const handleBuyCrypto = useCallback(() => {
        const addr = address ?? walletRef.current?.addr;
        if (!addr) {
            console.warn("[web3auth] buyCrypto: no wallet address");
            return;
        }
        const opts = configRef.current.web3AuthOptions.onramp;
        const provider = String(opts?.provider ?? "moonpay");
        const fiat = String(opts?.defaultFiat ?? "usd");
        const amount = Number(opts?.defaultAmount ?? 100);

        let url = "";
        if (provider === "transak") {
            const key = String(opts?.transakApiKey ?? "");
            url =
                "https://global.transak.com?apiKey=" +
                encodeURIComponent(key) +
                "&walletAddress=" +
                encodeURIComponent(addr) +
                "&defaultFiatAmount=" +
                amount +
                "&defaultFiatCurrency=" +
                fiat.toUpperCase() +
                "&themeColor=2563eb";
        } else if (provider === "ramp") {
            const key = String(opts?.rampApiKey ?? "");
            url =
                "https://buy.ramp.network?hostApiKey=" +
                encodeURIComponent(key) +
                "&userAddress=" +
                encodeURIComponent(addr) +
                "&swapAsset=ETH" +
                "&fiatValue=" +
                amount +
                "&fiatCurrency=" +
                fiat.toUpperCase();
        } else {
            const key = String(opts?.moonpayApiKey ?? "");
            url =
                "https://buy.moonpay.com?apiKey=" +
                encodeURIComponent(key) +
                "&walletAddress=" +
                encodeURIComponent(addr) +
                "&baseCurrencyAmount=" +
                amount +
                "&baseCurrencyCode=" +
                fiat.toLowerCase() +
                "&currencyCode=eth" +
                "&lockAmount=true" +
                "&theme=dark";
        }

        window.open(url, "_blank", "noopener,noreferrer");
    }, [address]);

    const showWalletUI = useCallback(async () => {
        setShowWalletUIModal(true);
    }, []);

    // Wallet services plugin is always "ready" in this implementation
    const walletServicesReady = true;

    // -- Build the web3Auth object (for backwards compat) --
    const web3Auth = useMemo(
        () => ({
            connectedConnectorName: connectorName,
            switchChain,
        }),
        [connectorName, switchChain],
    );

    const value: Web3AuthContextValue = useMemo(
        () => ({
            isInitialized,
            isConnected,
            isConnecting,
            provider,
            userInfo,
            chainId,
            address,
            connectorName,
            connectError,
            isDisconnecting,
            connect,
            disconnect,
            switchChain,
            showFunding,
            showWalletUI,
            walletServicesReady,
            web3Auth,
        }),
        [
            isInitialized,
            isConnected,
            isConnecting,
            provider,
            userInfo,
            chainId,
            address,
            connectorName,
            connectError,
            isDisconnecting,
            connect,
            disconnect,
            switchChain,
            showFunding,
            showWalletUI,
            walletServicesReady,
            web3Auth,
        ],
    );

    return (
        <Web3AuthI18nProvider locale={locale}>
            <Web3AuthContext.Provider value={value}>
                {children}
                {showLoginModal && (
                    <LoginModal
                        appName={uiConfig?.appName ?? "DTOKEN"}
                        theme={uiConfig?.mode ?? "dark"}
                        walletInstalled={walletInstalled}
                        walletConnectEnabled={Boolean(
                            configRef.current.web3AuthOptions.walletConnect
                                ?.projectId,
                        )}
                        onRequestOtp={handleRequestOtp}
                        onVerifyOtp={handleVerifyOtp}
                        onSocialLogin={handleSocialLogin}
                        onWalletLogin={async (wallet) => {
                            const w = String(wallet ?? "").toLowerCase();
                            if (w.includes("metamask"))
                                return await connectInjectedWallet("metamask");
                            if (w.includes("coinbase"))
                                return await connectInjectedWallet("coinbase");
                            if (w.includes("rabby"))
                                return await connectInjectedWallet("rabby");
                            if (w.includes("okx"))
                                return await connectInjectedWallet("okx");
                            if (w.includes("bitget"))
                                return await connectInjectedWallet("bitget");
                            if (w.includes("tokenpocket"))
                                return await connectInjectedWallet(
                                    "tokenpocket",
                                );
                            if (w.includes("trust"))
                                return await connectInjectedWallet("trust");
                            if (w.includes("imtoken"))
                                return await connectInjectedWallet("imtoken");
                            if (w.includes("mathwallet") || w.includes("math"))
                                return await connectInjectedWallet(
                                    "mathwallet",
                                );
                            if (w.includes("subwallet"))
                                return await connectInjectedWallet("subwallet");
                            if (w.includes("talisman"))
                                return await connectInjectedWallet("talisman");
                            if (w.includes("safe")) {
                                const injected =
                                    await connectInjectedWallet("safe");
                                if (injected.success) return injected;
                                return await connectWalletConnect();
                            }
                            if (w.includes("ledger"))
                                return await connectWalletConnect();
                            if (w.includes("walletconnect") || w.includes("wc"))
                                return await connectWalletConnect();
                            return await connectInjectedWallet("injected");
                        }}
                        onClose={handleCloseLoginModal}
                        loading={false}
                        error={connectError?.message ?? null}
                        socialProviders={["google", "github", "twitter"]}
                    />
                )}
                <WalletUIModal
                    open={showWalletUIModal}
                    onClose={() => setShowWalletUIModal(false)}
                    theme={uiConfig?.mode ?? "dark"}
                    address={address ?? walletRef.current?.addr ?? null}
                    provider={provider}
                    userInfo={userInfo}
                    connectorName={connectorName}
                    chains={
                        (configRef.current.web3AuthOptions.chains ??
                            []) as CustomChainConfig[]
                    }
                    tokensByChainId={
                        configRef.current.web3AuthOptions.walletUI
                            ?.tokensByChainId ?? {}
                    }
                    onAddFunds={() => setShowTopUpModal(true)}
                />
                <TopUpModal
                    open={showTopUpModal}
                    onClose={() => setShowTopUpModal(false)}
                    theme={uiConfig?.mode ?? "dark"}
                    address={address ?? walletRef.current?.addr ?? null}
                    onBuyCrypto={handleBuyCrypto}
                    chainId={chainId}
                    tokensByChainId={
                        configRef.current.web3AuthOptions.walletUI
                            ?.tokensByChainId ?? {}
                    }
                    nativeSymbol={
                        configRef.current.web3AuthOptions.chains?.find(
                            (c) => c.chainId === chainId,
                        )?.ticker || "ETH"
                    }
                    nativeName={
                        configRef.current.web3AuthOptions.chains?.find(
                            (c) => c.chainId === chainId,
                        )?.tickerName || "Ether"
                    }
                />
                <ConfirmTxModal
                    open={showTxConfirm}
                    onConfirm={handleTxConfirm}
                    onCancel={handleTxCancel}
                    theme={uiConfig?.mode ?? "dark"}
                    tx={confirmTx ?? undefined}
                    backendUrl={authBackendUrl}
                    token={walletRef.current?.token}
                    nativeSymbol={
                        configRef.current.web3AuthOptions.chains?.find(
                            (c) => c.chainId === chainId,
                        )?.ticker ||
                        chainMeta?.symbol ||
                        ""
                    }
                    estimatedFee={estimatedFee}
                />
                <ConfirmSignModal
                    open={showSignConfirm}
                    onConfirm={handleSignConfirm}
                    onCancel={handleSignCancel}
                    theme={uiConfig?.mode ?? "dark"}
                    message={signMessage}
                    backendUrl={authBackendUrl}
                    token={walletRef.current?.token}
                />
            </Web3AuthContext.Provider>
        </Web3AuthI18nProvider>
    );
}

// ---------------------------------------------------------------------------
// Hooks — mirror @web3auth/modal/react
// ---------------------------------------------------------------------------

function useWeb3AuthContext(): Web3AuthContextValue {
    const ctx = useContext(Web3AuthContext);
    if (!ctx) {
        throw new Error(
            "useWeb3Auth* hooks must be used within a <Web3AuthProvider>",
        );
    }
    return ctx;
}

export function useWeb3Auth() {
    const ctx = useWeb3AuthContext();
    return {
        isInitialized: ctx.isInitialized,
        web3Auth: ctx.web3Auth,
        isConnected: ctx.isConnected,
        provider: ctx.provider,
        address: ctx.address,
        chainId: ctx.chainId,
        switchChain: ctx.switchChain,
    };
}

export function useWeb3AuthConnect() {
    const ctx = useWeb3AuthContext();
    return {
        connect: ctx.connect,
        loading: ctx.isConnecting,
        error: ctx.connectError,
        connectorName: ctx.connectorName,
    };
}

export function useWeb3AuthDisconnect() {
    const ctx = useWeb3AuthContext();
    return {
        disconnect: ctx.disconnect,
        loading: ctx.isDisconnecting,
    };
}

export function useWeb3AuthUser() {
    const ctx = useWeb3AuthContext();
    return { userInfo: ctx.userInfo };
}

export function useFunding() {
    const ctx = useWeb3AuthContext();
    return {
        showFunding: ctx.showFunding,
        loading: false,
        error: null,
    };
}

export function useWalletUI() {
    const ctx = useWeb3AuthContext();
    return {
        showWalletUI: ctx.showWalletUI,
        loading: false,
        error: null,
    };
}

export function useWalletServicesPlugin() {
    return { ready: true };
}
