import React from 'react';
import {
  Activity,
  Bell,
  BellOff,
  Bluetooth,
  Crosshair,
  FileText,
  FolderKanban,
  Inbox,
  LayoutDashboard,
  LogIn,
  LogOut,
  Map as MapIcon,
  RefreshCw,
  Users,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type { GeoFix } from '../types/sos';

export type DashboardTab =
  | 'overview'
  | 'all_cases'
  | 'incident_map'
  | 'rescue_teams'
  | 'case_notes'
  | 'live_testing'
  | 'nearby_devices'
  | 'received_alerts';

interface SidebarProps {
  activeTab: DashboardTab;
  onSelectTab: (tab: DashboardTab) => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  pendingCount: number;
  totalCasesCount: number;
  teamsCount: number;
  notesCount: number;
  nearbyPeersCount?: number;
  receivedAlertsCount?: number;
  pendingOfflineCount?: number;
  isOnline: boolean;
  wsConnected: boolean;
  deviceId: string;
  currentFix: GeoFix | null;
  gpsError: string | null;
  isAcquiringGps: boolean;
  onRefreshGps: () => void;
  notificationsEnabled: boolean;
  notifPermission: NotificationPermission | 'unsupported';
  onToggleNotifications: () => void;
  user: User | null;
  onSignIn: () => void;
  onSignOut: () => void;
  inboxUnreadCount?: number;
  onOpenInbox?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeTab,
  onSelectTab,
  mobileOpen,
  onCloseMobile,
  pendingCount,
  totalCasesCount,
  teamsCount,
  notesCount,
  nearbyPeersCount = 0,
  receivedAlertsCount = 0,
  pendingOfflineCount = 0,
  isOnline,
  wsConnected,
  deviceId,
  currentFix,
  gpsError,
  isAcquiringGps,
  onRefreshGps,
  notificationsEnabled,
  notifPermission,
  onToggleNotifications,
  user,
  onSignIn,
  onSignOut,
  inboxUnreadCount = 0,
  onOpenInbox,
}) => {
  const navItems: Array<{
    id: DashboardTab;
    label: string;
    icon: React.ReactNode;
    count?: number;
  }> = [
    {
      id: 'overview',
      label: 'Overview',
      icon: <LayoutDashboard className="w-4 h-4 shrink-0" />,
      count: pendingCount > 0 ? pendingCount : undefined,
    },
    {
      id: 'all_cases',
      label: 'All Cases',
      icon: <FolderKanban className="w-4 h-4 shrink-0" />,
      count: totalCasesCount > 0 ? totalCasesCount : undefined,
    },
    {
      id: 'incident_map',
      label: 'Incident Map',
      icon: <MapIcon className="w-4 h-4 shrink-0" />,
    },
    {
      id: 'received_alerts',
      label: 'Received Alerts',
      icon: <Inbox className="w-4 h-4 shrink-0" />,
      count: receivedAlertsCount > 0 ? receivedAlertsCount : undefined,
    },
    {
      id: 'nearby_devices',
      label: 'Nearby Devices',
      icon: <Bluetooth className="w-4 h-4 shrink-0" />,
      count: nearbyPeersCount > 0 ? nearbyPeersCount : undefined,
    },
    {
      id: 'live_testing',
      label: 'Live SOS Testing',
      icon: <Activity className="w-4 h-4 shrink-0" />,
      count: pendingOfflineCount > 0 ? pendingOfflineCount : undefined,
    },
    {
      id: 'rescue_teams',
      label: 'Rescue Teams',
      icon: <Users className="w-4 h-4 shrink-0" />,
      count: teamsCount > 0 ? teamsCount : undefined,
    },
    {
      id: 'case_notes',
      label: 'Case Notes',
      icon: <FileText className="w-4 h-4 shrink-0" />,
      count: notesCount > 0 ? notesCount : undefined,
    },
  ];

  const handleNavClick = (tab: DashboardTab) => {
    onSelectTab(tab);
    onCloseMobile();
  };

  const sidebarBody = (
    <div className="flex flex-col h-full bg-[#0F172A] text-slate-100 w-[264px] border-r border-slate-800/80">
      {/* Brand Lockup */}
      <div className="px-5 py-5 border-b border-slate-800/90 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-red-600 flex items-center justify-center shrink-0">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="w-5 h-5 text-white"
              aria-hidden="true"
            >
              <path d="M12 2v4" />
              <path d="M12 18v4" />
              <path d="M4.93 4.93l2.83 2.83" />
              <path d="M16.24 16.24l2.83 2.83" />
              <path d="M2 12h4" />
              <path d="M18 12h4" />
              <circle cx="12" cy="12" r="3" />
            </svg>
          </div>
          <div className="min-w-0">
            <div className="text-sm font-bold tracking-tight text-white truncate">
              FieldLink
            </div>
            <div className="text-[11px] font-medium text-slate-400 truncate">
              Response Network
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={onCloseMobile}
          className="lg:hidden p-1.5 text-slate-400 hover:text-white rounded-md"
          aria-label="Close navigation menu"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Primary Navigation */}
      <nav aria-label="Primary Sidebar Navigation" className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
        {navItems.map((item) => {
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => handleNavClick(item.id)}
              className={`w-full flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                isActive
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-300 hover:bg-slate-800/50 hover:text-white'
              }`}
            >
              <span className="flex items-center gap-3 min-w-0">
                <span className={isActive ? 'text-red-400' : 'text-slate-400'}>
                  {item.icon}
                </span>
                <span className="truncate">{item.label}</span>
              </span>
              {item.count !== undefined && (
                <span
                  className={`text-xs font-mono tabular-nums ${
                    item.id === 'overview' && pendingCount > 0
                      ? 'text-red-400 font-semibold'
                      : 'text-slate-400'
                  }`}
                >
                  {item.count}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Bottom Device Connection Status & Account Controls */}
      <div className="p-4 border-t border-slate-800/90 space-y-3 bg-[#0B1120]">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-slate-400 font-medium">Device Connection</span>
            <span
              className={`inline-flex items-center gap-1.5 font-semibold ${
                isOnline ? 'text-emerald-400' : 'text-amber-400'
              }`}
            >
              {isOnline ? (
                <Wifi className="w-3.5 h-3.5" />
              ) : (
                <WifiOff className="w-3.5 h-3.5" />
              )}
              {isOnline ? (wsConnected ? 'Online · Live' : 'Online') : 'Offline Mesh'}
            </span>
          </div>

          <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-300">
            <span className="inline-flex items-center gap-1.5 truncate">
              <Crosshair className="w-3 h-3 text-slate-400 shrink-0" />
              {currentFix
                ? `${currentFix.latitude.toFixed(4)}, ${currentFix.longitude.toFixed(4)}`
                : isAcquiringGps
                ? 'Acquiring GPS...'
                : gpsError
                ? 'GPS Unavailable'
                : 'GPS Unavailable (Tap Refresh)'}
            </span>
            <button
              type="button"
              onClick={onRefreshGps}
              disabled={isAcquiringGps}
              className="text-slate-400 hover:text-white shrink-0"
              title="Refresh GPS fix"
              aria-label="Refresh GPS fix"
            >
              <RefreshCw
                className={`w-3 h-3 ${isAcquiringGps ? 'animate-spin' : ''}`}
              />
            </button>
          </div>

          <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-slate-400">
            <span>Device ID</span>
            <span className="truncate max-w-[140px] text-slate-300">{deviceId}</span>
          </div>
        </div>

        <div className="pt-2 border-t border-slate-800 space-y-2">
          {onOpenInbox && (
            <button
              type="button"
              onClick={() => {
                onOpenInbox();
                onCloseMobile();
              }}
              className="w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium bg-slate-800/80 hover:bg-slate-800 text-slate-200 transition-colors"
            >
              <span className="flex items-center gap-2">
                <Bell className="w-3.5 h-3.5 text-red-400" />
                <span>Alert Inbox</span>
              </span>
              {inboxUnreadCount > 0 && (
                <span className="text-xs font-mono tabular-nums font-bold text-red-400">
                  {inboxUnreadCount}
                </span>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={onToggleNotifications}
            className="w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium bg-slate-800/80 hover:bg-slate-800 text-slate-200 transition-colors"
          >
            <span className="flex items-center gap-2">
              {notificationsEnabled && notifPermission === 'granted' ? (
                <Bell className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <BellOff className="w-3.5 h-3.5 text-slate-400" />
              )}
              <span>
                {notificationsEnabled && notifPermission === 'granted'
                  ? 'Alerts Enabled'
                  : 'Enable Alerts'}
              </span>
            </span>
          </button>

          {user ? (
            <div className="flex items-center justify-between gap-2 pt-1">
              <div className="min-w-0">
                <div className="text-xs font-medium text-white truncate">
                  {user.displayName || 'Responder'}
                </div>
                <div className="text-[11px] text-slate-400 truncate">
                  {user.email}
                </div>
              </div>
              <button
                type="button"
                onClick={onSignOut}
                title="Sign Out"
                aria-label="Sign Out"
                className="p-2 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 transition-colors shrink-0"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={onSignIn}
              className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold bg-white text-slate-900 hover:bg-slate-100 transition-colors"
            >
              <LogIn className="w-3.5 h-3.5" />
              Sign In with Google
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Static Sidebar */}
      <aside className="hidden lg:block shrink-0">{sidebarBody}</aside>

      {/* Mobile Drawer Overlay */}
      {mobileOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/60"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative z-10 flex h-full">{sidebarBody}</div>
        </div>
      )}
    </>
  );
};
