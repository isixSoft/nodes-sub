// config.ts — 静态配置（不含密钥）。密钥/环境配置见 settings.ts（存 Neon）。

// 路径：e 前十位 = 后台；其余 = 应急后门
export const ADMIN_PATH = "/2718281828";
export const FALLBACK_PATH = "/8281828172";

/**
 * 旧版后台(壳页 + 分离的 pane)的路径。
 * 保留不删，作为备用入口。
 */
export const CLASSIC_PATH = ADMIN_PATH + "/classic";

// 后台登录有效期(秒):90 天
export const AUTH_MAX_AGE = 7776000;

// 节点历史保留条数(给"恢复上一版")
export const NODE_HISTORY = 5;

// 后端返回给客户端的节点总数上限。
export const NODE_CAP = 100;
