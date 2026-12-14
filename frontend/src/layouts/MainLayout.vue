<template>
  <div class="layout-container" @keydown.esc="closeDrawer">
    <header class="navbar" v-if="!isImmersive">
      <div class="logo-area">
        <button ref="navSwitch" type="button" class="nav-switch" aria-controls="main-navigation"
          :aria-expanded="expanded" :title="expanded ? '收起侧边栏' : '展开侧边栏'"
          :aria-label="expanded ? '收起侧边栏' : '展开侧边栏'" @click="toggleNavigation">
          <el-icon><Fold v-if="expanded" /><Expand v-else /></el-icon>
        </button>
        <BrandMark :size="40" />
        <span class="system-title">{{ BRAND.name }} <small>{{ BRAND.latin }}</small></span>
        <span class="brand-product">{{ BRAND.product }}</span>
        <span class="system-badge">管理后台</span>
      </div>
      <div class="user-area" v-if="userStore.isLoggedIn">
        <span class="username">
          欢迎您，{{ userStore.displayName }}
          <el-tag color="#f56c6c" size="small" effect="dark" class="role-badge" style="border: none;">
            {{ userStore.roleLabel }}
          </el-tag>
        </span>
        <el-button class="logout-btn" text @click="router.push('/face/manage')">
          <el-icon><UserFilled /></el-icon> 个人安全
        </el-button>
        <el-button class="logout-btn" text @click="handleLogout">
          <el-icon class="logout-icon"><SwitchButton /></el-icon> 退出
        </el-button>
      </div>
    </header>

    <div class="main-layout">
      <div v-if="drawer && !isImmersive" class="nav-scrim" @click="closeDrawer"></div>
      <aside v-if="!isImmersive" v-show="!mobile || drawer" id="main-navigation" aria-label="主导航"
        class="sidebar" :class="{ compact: compactNavigation }">
        <el-menu
          router
          :default-active="activeMenu"
          :collapse="compactNavigation"
          :collapse-transition="false"
          @select="closeDrawer"
          class="side-menu"
        >
          <!-- 动态渲染菜单 -->
          <template v-for="group in menuGroups" :key="group.name">
            <!-- 单个菜单项（无分组名或独立项，例如工作台） -->
            <template v-if="!group.name || group.name === '工作台'">
              <el-menu-item
                v-for="item in group.children"
                :key="item.path"
                :index="item.path"
              >
                <el-icon><component :is="item.menuIcon" /></el-icon>
                <template #title>{{ item.meta.title }}</template>
              </el-menu-item>
            </template>
            <!-- 分组子菜单 -->
            <el-sub-menu v-else :index="group.name">
              <template #title>
                <el-icon><component :is="group.icon" /></el-icon>
                <span>{{ group.name }}</span>
              </template>
              <el-menu-item
                v-for="item in group.children"
                :key="item.path"
                :index="item.path"
              >
                <el-icon><component :is="item.menuIcon" /></el-icon>
                <span>{{ item.meta.title }}</span>
              </el-menu-item>
            </el-sub-menu>
          </template>
        </el-menu>
        <div class="sidebar-footer">
          <button v-if="userStore.canAccess({ minLevel: 1, permission: PERMISSIONS.STATISTICS_VIEW })" class="dashboard-shortcut" type="button"
            title="数据大屏" aria-label="数据大屏" @click="router.push('/statistics/dashboard')">
            <el-icon><DataAnalysis /></el-icon>
            <span v-if="!compactNavigation"><b>数据大屏</b><small>人口统计总览</small></span>
            <span v-if="!compactNavigation" class="shortcut-arrow">→</span>
          </button>
          <p>系统版本 V1.0</p>
          <p>{{ BRAND.tagline }}</p>
        </div>
      </aside>

      <main class="main-content" :inert="drawer" :class="{ 'is-immersive': isImmersive }">
        <!-- 面包屑导航 -->
        <div class="breadcrumb-container" v-if="$route.path !== '/home' && !isImmersive">
          <el-breadcrumb separator="/">
            <el-breadcrumb-item :to="{ path: '/home' }">工作台</el-breadcrumb-item>
            <el-breadcrumb-item v-if="$route.meta.group">{{ $route.meta.group }}</el-breadcrumb-item>
            <el-breadcrumb-item>{{ $route.meta.title }}</el-breadcrumb-item>
          </el-breadcrumb>
        </div>
        <div class="page-wrapper">
          <router-view v-slot="{ Component }">
            <section v-if="pageRenderError" class="page-render-error" role="alert">
              <el-result icon="error" title="页面加载异常" sub-title="页面未能正常渲染，请重试或返回工作台继续操作。">
                <template #extra>
                  <el-button type="primary" @click="retryCurrentPage">重新加载当前页</el-button>
                  <el-button @click="goHome">返回工作台</el-button>
                </template>
              </el-result>
            </section>
            <Transition v-else name="assistant-page"><component :is="Component" :key="pageRenderKey" /></Transition>
          </router-view>
        </div>
      </main>
    </div>
  </div>
  <AssistantRobot v-if="showAssistantEntry && !drawer" />
</template>

<script setup>
import { computed, markRaw, onErrorCaptured, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  Platform,
  User,
  HomeFilled,
  Fold,
  Expand,
  Switch,
  Postcard,
  Setting,
  SwitchButton,
  StarFilled,
  UserFilled,
  Menu,
  Document,
  Finished,
  Collection,
  Search,
  DataAnalysis,
  TrendCharts,
  Download,
  CircleClose,
  Location,
  ChatDotRound
} from '@element-plus/icons-vue';
import { useUserStore } from '../stores/user';
import { resolveLandingPath } from '../utils/routeAccess.js';
import { ROLE_BADGE_TYPE } from '../constants/roles';
import { PERMISSIONS } from '../constants/permissions.js';
import { useRouter, useRoute } from 'vue-router';
import { ElMessageBox, ElMessage } from 'element-plus';
import AssistantRobot from '../components/assistant/AssistantRobot.vue';
import BrandMark from '../components/BrandMark.vue';
import { BRAND } from '../constants/brand.js';

const userStore = useUserStore();
const router = useRouter();
const route = useRoute();
const compactScreen = window.matchMedia('(max-width: 760px)')
const navKey = 'yixun.sidebar.collapsed'
const mobile = ref(compactScreen.matches)
const drawer = ref(false)
const navSwitch = ref(null)
const collapsed = ref(false)
try { collapsed.value = localStorage.getItem(navKey) === '1' } catch { /* 禁止存储时仍可切换 */ }
const compactNavigation = computed(() => !mobile.value && collapsed.value)
const expanded = computed(() => mobile.value ? drawer.value : !collapsed.value)
function closeDrawer() {
  if (!drawer.value) return
  drawer.value = false
  navSwitch.value?.focus()
}
function toggleNavigation() {
  if (mobile.value) {
    drawer.value = !drawer.value
    return
  }
  collapsed.value = !collapsed.value
  try { localStorage.setItem(navKey, collapsed.value ? '1' : '0') } catch { /* 仅本次有效 */ }
}
function syncNavigation(event) {
  mobile.value = event.matches
  closeDrawer()
}
onMounted(() => compactScreen.addEventListener('change', syncNavigation))
onUnmounted(() => compactScreen.removeEventListener('change', syncNavigation))
const pageRenderError = ref(null)
const pageReloadToken = ref(0)
// 助手的 tab 切换仅变更查询参数，保留本页输入和运行记录。
const pageRenderKey = computed(() => `${route.name === 'PolicyAssistant' ? route.path : route.fullPath}:${pageReloadToken.value}`)

// 子页面运行时异常不再直接留下空白内容区，而是提供就地恢复入口。
onErrorCaptured((error, _instance, info) => {
  console.error('[页面渲染失败]', { error, info, route: route.fullPath })
  pageRenderError.value = error
  return false
})

watch(() => route.fullPath, () => {
  closeDrawer()
  pageRenderError.value = null
})

function retryCurrentPage() {
  pageRenderError.value = null
  pageReloadToken.value += 1
}

function goHome() {
  pageRenderError.value = null
  router.replace(resolveLandingPath(userStore.permissions, userStore.permissionLevel, router.getRoutes()))
}

const isImmersive = computed(() => route.meta.immersive === true);
const assistantRoute = router.resolve({ name: 'PolicyAssistant' });
const showAssistantEntry = computed(() => userStore.isLoggedIn && !isImmersive.value
  && route.name !== assistantRoute.name && userStore.canAccess(assistantRoute.meta));

/** 菜单图标映射：路由 meta.icon 为字符串名，这里转为真实组件 */
const MENU_ICON_MAP = Object.freeze({
  Platform: markRaw(Platform),
  User: markRaw(User),
  HomeFilled: markRaw(HomeFilled),
  Switch: markRaw(Switch),
  Postcard: markRaw(Postcard),
  Setting: markRaw(Setting),
  SwitchButton: markRaw(SwitchButton),
  StarFilled: markRaw(StarFilled),
  UserFilled: markRaw(UserFilled),
  Menu: markRaw(Menu),
  Document: markRaw(Document),
  Finished: markRaw(Finished),
  Collection: markRaw(Collection),
  Search: markRaw(Search),
  DataAnalysis: markRaw(DataAnalysis),
  TrendCharts: markRaw(TrendCharts),
  Download: markRaw(Download),
  CircleClose: markRaw(CircleClose),
  Location: markRaw(Location),
  ChatDotRound: markRaw(ChatDotRound)
});

function resolveMenuIcon(name) {
  return MENU_ICON_MAP[name] || MENU_ICON_MAP.Menu;
}

const roleBadgeType = computed(() => ROLE_BADGE_TYPE[userStore.roleCode] || 'info');

const activeMenu = computed(() => {
  return route.meta.activeMenu || route.path;
});

const menuGroups = computed(() => {
  const routes = router.getRoutes();

  // 过滤出需要显示在菜单中并且当前角色有权限访问的路由
  const visibleRoutes = routes.filter(r =>
    r.meta &&
    r.meta.menu === true &&
    userStore.canAccess(r.meta)
  );

  // 按照 order 排序
  visibleRoutes.sort((a, b) => (a.meta.order || 99) - (b.meta.order || 99));

  // 分组
  const groups = {};
  visibleRoutes.forEach(r => {
    const groupName = r.meta.group || '';
    if (!groups[groupName]) {
      groups[groupName] = {
        name: groupName,
        icon: resolveMenuIcon(getGroupIcon(groupName) || r.meta.icon),
        children: []
      };
    }
    groups[groupName].children.push({
      ...r,
      menuIcon: resolveMenuIcon(r.meta.icon)
    });
  });

  const result = Object.values(groups);

  result.sort((a, b) => {
    if (a.name === '工作台' || a.name === '') return -1;
    if (b.name === '工作台' || b.name === '') return 1;
    return 0;
  });

  return result;
});

function getGroupIcon(groupName) {
  const map = {
    '人口户籍': 'User',
    '业务办理': 'Switch',
    '扩展业务': 'StarFilled',
    '查询统计': 'DataAnalysis',
    '系统管理': 'Setting',
    '个人安全': 'UserFilled',
    '智能办理助手': 'ChatDotRound'
  };
  return map[groupName] || 'Menu';
}

const handleLogout = () => {
  ElMessageBox.confirm('确定要退出登录并返回登录页面吗？', '系统安全提示', {
    confirmButtonText: '确定退出',
    cancelButtonText: '取消',
    type: 'warning',
  })
    .then(async () => {
      let completed = false
      try {
        await userStore.logout()
        completed = true
      } finally {
        await router.replace('/login')
      }
      if (completed) ElMessage.success('已安全退出系统')
    })
    .catch(() => {});
};
</script>

<script>
// 图标组件注册供动态解析
import { 
  Platform, User, HomeFilled, Switch, Postcard, Setting, SwitchButton, StarFilled, UserFilled, Menu, Document, Finished, Collection, Search, DataAnalysis, TrendCharts
} from '@element-plus/icons-vue';

export default {
  components: {
    Platform, User, HomeFilled, Switch, Postcard, Setting, SwitchButton, StarFilled, UserFilled, Menu, Document, Finished, Collection, Search, DataAnalysis, TrendCharts
  }
}
</script>

<style scoped>
.layout-container {
  display: flex;
  flex-direction: column;
  height: 100vh;
  background-color: var(--el-bg-color-page, #f5f7fa);
}

.navbar {
  height: 65px;
  flex: 0 0 65px;
  background: linear-gradient(100deg, #0a1b33 0%, #112640 100%);
  color: white;
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0 28px 0 12px;
  box-shadow: 0 1px 4px rgba(0,21,41,0.08);
  z-index: 10;
}

.logo-area {
  display: flex;
  align-items: center;
  gap: 12px;
}
.nav-switch {
  display: grid; place-items: center; width: 40px; height: 40px;
  border: 0; border-radius: 7px; color: #e3eff8; font-size: 21px;
  background: transparent; cursor: pointer;
}
.nav-switch:hover { background: #ffffff1a; color: white; }
.nav-switch:focus-visible { outline: 2px solid #7ce5d3; }

.logo-icon {
  font-size: 24px;
}

.system-title {
  white-space: nowrap;
  font-size: 21px;
  font-weight: 700;
  letter-spacing: .5px;
}

.system-title small { font-size: 11px; font-weight: 500; letter-spacing: 1.5px; margin-left: 6px; color: #7ce5d3; }
.brand-product { font-size: 13px; color: #d1e1eb; }

@media (max-width: 900px) {
  .brand-product, .system-badge, .system-title small { display: none; }
}

.system-badge {
  font-size: 12px;
  background: rgba(255,255,255,0.25);
  padding: 4px 14px;
  border-radius: 14px;
  margin-left: 4px;
  color: rgba(255,255,255,0.9);
}

.user-area {
  display: flex;
  align-items: center;
  gap: 20px;
}

.username {
  font-size: 14px;
  display: flex;
  align-items: center;
  gap: 12px;
}

.role-badge {
  font-size: 12px;
  border-radius: 4px;
}

.user-area .logout-btn.is-text {
  color: rgba(255,255,255,0.85);
  margin-left: 0;
}
.user-area .logout-btn.is-text:is(:hover, :focus, :active) {
  color: white;
  background-color: rgba(255, 255, 255, 0.1);
}

.main-layout {
  position: relative;
  display: flex;
  flex: 1;
  overflow: hidden;
}

.sidebar {
  width: 224px;
  flex: none;
  min-height: 0;
  overflow: hidden;
  background-color: white;
  border-right: 1px solid var(--el-border-color-light, #e4e7ed);
  display: flex;
  flex-direction: column;
}

.side-menu {
  flex: 1;
  min-height: 0;
  border-right: none;
  overflow-y: auto;
  padding: 20px 15px 0;
}

:deep(.el-menu-item),
:deep(.el-sub-menu__title) {
  height: 52px;
  margin-bottom: 7px;
  padding: 0 17px !important;
  border-radius: 8px;
  color: #263b59;
  font-size: 15px;
}

:deep(.el-menu-item .el-icon),
:deep(.el-sub-menu__title .el-icon) {
  font-size: 20px;
  margin-right: 14px;
}

:deep(.el-menu-item.is-active) {
  background: linear-gradient(100deg, #edf4ff 0%, #e9f0fd 100%) !important;
  color: #2861d5 !important;
}

:deep(.el-menu-item.is-active)::before {
  display: none;
}

.sidebar-footer {
  padding: 20px 16px 22px;
  font-size: 12px;
  color: var(--el-text-color-regular, #606266);
  text-align: center;
  border-top: 1px solid var(--el-border-color-light, #e4e7ed);
  background: linear-gradient(180deg, #fbfcfe 0%, #f4f7fb 100%);
}

.sidebar-footer p {
  margin: 4px 0;
}

.main-content {
  flex: 1;
  display: flex;
  flex-direction: column;
  background-color: #f4f7fb;
  min-width: 0; /* 修复 flex 子项内容过宽导致溢出的问题 */
  overflow: hidden;
}

.breadcrumb-container {
  padding: 16px 24px 0 24px;
  background-color: #f0f2f5;
}

.page-wrapper {
  flex: 1;
  padding: 22px;
  overflow: auto; /* 允许横向和纵向滚动 */
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}

.page-wrapper::-webkit-scrollbar {
  width: 6px;
}

.page-wrapper::-webkit-scrollbar-thumb {
  background: transparent;
}

@media (max-width: 760px) {
  .navbar { padding-inline: 8px 12px; }
  .logo-area { gap: 6px; }
  .user-area { gap: 6px; }
  .user-area .logout-btn.is-text { padding-inline: 5px; min-height: 40px; }
  .username { display: none; }
  .sidebar { position: absolute; inset: 0 auto 0 0; width: min(258px, 82vw); z-index: 101; }
  .nav-scrim { position: absolute; inset: 0; z-index: 100; background: rgb(10 27 51 / 38%); }
  .breadcrumb-container { padding: 12px 12px 0; }
  .breadcrumb-container :deep(.el-breadcrumb) { font-size: 12px; line-height: 1.7; }
  .page-wrapper { padding: 12px; }
}

.page-render-error {
  display: grid;
  min-height: 360px;
  place-items: center;
  background: #fff;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 12px;
}

/* 沉浸式大屏模式样式 */
.main-content.is-immersive {
  background-color: #020f28;
}

.main-content.is-immersive .page-wrapper {
  padding: 0;
  overflow: hidden;
}

.dashboard-shortcut { width: 100%; display: flex; align-items: center; gap: 10px; border: 0; border-radius: 10px; padding: 11px 10px; margin: -5px 0 14px; background: linear-gradient(120deg, #123c70, #286bd4); color: #fff; text-align: left; cursor: pointer; box-shadow: 0 7px 16px rgba(33, 91, 178, .22); transition: transform .2s ease, box-shadow .2s ease; }
.dashboard-shortcut:hover { transform: translateY(-2px); box-shadow: 0 10px 20px rgba(33, 91, 178, .3); }
.dashboard-shortcut .el-icon { font-size: 20px; }
.dashboard-shortcut span:not(.shortcut-arrow) { display: flex; flex: 1; flex-direction: column; gap: 2px; }
.dashboard-shortcut b { font-size: 14px; }
.dashboard-shortcut small { font-size: 11px; opacity: .78; }
.shortcut-arrow { font-size: 18px; opacity: .86; }
.sidebar.compact { width: 64px; }
.compact .side-menu { width: 100%; padding: 14px 7px; overflow-x: hidden; }
.compact :deep(.el-menu-item), .compact :deep(.el-sub-menu__title),
.compact :deep(.el-menu-tooltip__trigger) { justify-content: center; padding: 0 !important; height: 46px; }
.compact :deep(.el-icon) { margin: 0; }
.compact :deep(.el-sub-menu.is-active > .el-sub-menu__title) { background: #edf4ff; color: #2861d5; }
.compact .sidebar-footer { padding: 12px 9px; }
.compact .sidebar-footer p { display: none; }
.compact .dashboard-shortcut { justify-content: center; margin: 0; box-shadow: none; }
@media (min-width: 761px) and (prefers-reduced-motion: no-preference) {
  .sidebar { transition: width .2s cubic-bezier(.2,.8,.2,1); }
  .sidebar:not(.compact) .side-menu { min-width: 222px; }
}

.assistant-page-enter-active,.assistant-page-leave-active{transition:opacity .24s ease,transform .24s cubic-bezier(.2,.8,.2,1)}.assistant-page-enter-from{opacity:0;transform:translateY(14px) scale(.985)}.assistant-page-leave-to{opacity:0;transform:translateY(-8px)}
</style>
