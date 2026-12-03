import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bell,
  Calendar,
  Check,
  ChevronRight,
  ClipboardCheck,
  Download,
  Edit3,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Keyboard,
  LayoutDashboard,
  Loader2,
  LogOut,
  Menu,
  Mic,
  Moon,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Sun,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { BrandingProvider, useBranding } from './contexts/BrandingContext';
import { ThemeProvider, useTheme } from './contexts/ThemeContext';
import { usePushNotifications } from './hooks/usePushNotifications';
import { AudioRecordingItem } from './components/AudioRecordingItem';
import { ExportCenterPanel } from './components/ExportCenterPanel';
import { LiveDictationPanel } from './components/LiveDictationPanel';
import { ManualTextInputPanel } from './components/ManualTextInputPanel';
import { MyWorkPanel } from './components/MyWorkPanel';
import { OfflineBanner } from './components/OfflineBanner';
import { PWAInstallButton } from './components/PWAInstallButton';
import { SceneManagerPanel } from './components/SceneManagerPanel';
import { VoiceRecorderPanel } from './components/VoiceRecorderPanel';
import {
  LANGUAGE_OPTIONS,
  LanguageMode,
  PLATFORM_OPTIONS,
  PlatformFormat,
  Profile,
  ProjectSummary,
  ProjectWorkspaceData,
  RecordingItem,
} from './types/studio';

type NavSection =
  | 'dashboard'
  | 'record'
  | 'manual'
  | 'upload'
  | 'scripts'
  | 'scenes'
  | 'export'
  | 'settings'
  | 'workspace';

type ScriptsTab = 'scripts' | 'work';

interface DashboardPayload {
  profile: Profile;
  stats: {
    totalScripts: number;
    totalRecordings: number;
    totalExports: number;
  };
  recentScripts: ProjectSummary[];
  processingHistory: RecordingItem[];
}

const NAV_ITEMS: Array<{
  id: NavSection;
  label: string;
  icon: React.FC<{ className?: string }>;
}> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'record', label: 'Live Dictation', icon: Mic },
  { id: 'manual', label: 'Manual Text Input', icon: Keyboard },
  { id: 'scripts', label: 'My Scripts', icon: FileText },
  { id: 'upload', label: 'Upload Audio', icon: Upload },
  { id: 'scenes', label: 'Scene Manager', icon: Film },
  { id: 'export', label: 'Export Center', icon: Download },
  { id: 'settings', label: 'Settings', icon: Settings },
];

const VALID_NAV_SECTIONS: NavSection[] = [
  'dashboard',
  'record',
  'manual',
  'upload',
  'scripts',
  'scenes',
  'export',
  'settings',
  'workspace',
];

const ROUTE_STORAGE_KEY = 'vs_last_route';

function getInitialRoute(): {
  section: NavSection;
  scriptsTab: ScriptsTab;
  projectId: string | null;
} {
  if (typeof window === 'undefined') {
    return { section: 'dashboard', scriptsTab: 'scripts', projectId: null };
  }
  const params = new URLSearchParams(window.location.search);
  const rawSection = params.get('section');
  const rawTab = params.get('tab');
  const urlProjectId = params.get('projectId');

  // Map legacy notification/bookmark section=work cleanly into My Scripts -> My Work tab
  if (rawSection === 'work') {
    return { section: 'scripts', scriptsTab: 'work', projectId: null };
  }

  const resolvedTab: ScriptsTab = rawTab === 'work' ? 'work' : 'scripts';
  if (rawSection && VALID_NAV_SECTIONS.includes(rawSection as NavSection)) {
    return {
      section: rawSection as NavSection,
      scriptsTab: resolvedTab,
      projectId: urlProjectId || null,
    };
  }

  try {
    const saved = window.sessionStorage.getItem(ROUTE_STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved) as {
        section?: string;
        scriptsTab?: ScriptsTab;
        projectId?: string | null;
      };
      if (parsed.section === 'work') {
        return { section: 'scripts', scriptsTab: 'work', projectId: null };
      }
      if (
        parsed.section &&
        VALID_NAV_SECTIONS.includes(parsed.section as NavSection)
      ) {
        return {
          section: parsed.section as NavSection,
          scriptsTab: parsed.scriptsTab === 'work' ? 'work' : 'scripts',
          projectId: parsed.projectId || null,
        };
      }
    }
  } catch {
    // Ignore sessionStorage read errors
  }
  return { section: 'dashboard', scriptsTab: 'scripts', projectId: null };
}

function getTomorrowKolkataDateStr(): string {
  const todayIst = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const [y, m, d] = todayIst.split('-').map(Number);
  const tomorrowUtc = new Date(Date.UTC(y, m - 1, d + 1, 6, 30, 0));
  return tomorrowUtc.toISOString().slice(0, 10);
}

function formatScriptDateLabel(dateStr: string): string {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  const dt = new Date(Date.UTC(y, m - 1, d, 6, 30, 0));
  return dt.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

const StudioShell: React.FC = () => {
  const { user, loading, authError, signInWithGoogle, logout, apiFetch } =
    useAuth();
  const { theme, setTheme, toggleTheme } = useTheme();
  const {
    branding,
    isUploading: isUploadingLogo,
    uploadLogo,
    resetLogo,
  } = useBranding();
  const {
    supported: pushSupported,
    permission: pushPermission,
    isSubscribing: isSubscribingPush,
    enableNotifications,
  } = usePushNotifications();

  const initialRoute = React.useMemo(() => getInitialRoute(), []);
  const [activeNav, setActiveNav] = useState<NavSection>(initialRoute.section);
  const [scriptsTab, setScriptsTab] = useState<ScriptsTab>(
    initialRoute.scriptsTab
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [dashboard, setDashboard] = useState<DashboardPayload | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(
    initialRoute.projectId
  );
  const [workspace, setWorkspace] = useState<ProjectWorkspaceData | null>(null);

  const [isLoadingData, setIsLoadingData] = useState(false);
  const [isLoadingWorkspace, setIsLoadingWorkspace] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [transcriptionBanner, setTranscriptionBanner] = useState<string | null>(
    null
  );

  // New script modal
  const [newScriptModalOpen, setNewScriptModalOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newLang, setNewLang] = useState<LanguageMode>('auto');
  const [newPlatform, setNewPlatform] =
    useState<PlatformFormat>('youtube_video');
  const [isCreatingProject, setIsCreatingProject] = useState(false);

  // My Scripts filter, delete & Accept/Reject completion date flow
  const [scriptSearch, setScriptSearch] = useState('');
  const [confirmDeleteProjectId, setConfirmDeleteProjectId] = useState<
    string | null
  >(null);
  const [reviewMenuProjectId, setReviewMenuProjectId] = useState<string | null>(
    null
  );
  const [datePickerProject, setDatePickerProject] =
    useState<ProjectSummary | null>(null);
  const [completionDateDraft, setCompletionDateDraft] = useState('');
  const [datePickerError, setDatePickerError] = useState<string | null>(null);
  const [isUpdatingReview, setIsUpdatingReview] = useState(false);

  // Settings & Branding form
  const [settingsName, setSettingsName] = useState('');
  const [settingsLang, setSettingsLang] = useState<LanguageMode>('auto');
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [settingsSavedMsg, setSettingsSavedMsg] = useState(false);
  const logoFileInputRef = useRef<HTMLInputElement | null>(null);
  const [brandingSuccessMsg, setBrandingSuccessMsg] = useState<string | null>(
    null
  );
  const [brandingErrorMsg, setBrandingErrorMsg] = useState<string | null>(null);

  const activeProjectIdRef = React.useRef<string | null>(
    initialRoute.projectId
  );
  useEffect(() => {
    activeProjectIdRef.current = activeProjectId;
  }, [activeProjectId]);

  const scriptsTabRef = React.useRef<ScriptsTab>(initialRoute.scriptsTab);
  useEffect(() => {
    scriptsTabRef.current = scriptsTab;
  }, [scriptsTab]);

  const activeNavRef = React.useRef<NavSection>(initialRoute.section);
  useEffect(() => {
    activeNavRef.current = activeNav;
  }, [activeNav]);

  const workspaceRef = React.useRef<ProjectWorkspaceData | null>(null);
  useEffect(() => {
    workspaceRef.current = workspace;
  }, [workspace]);

  const navigateTo = useCallback(
    (
      nextSection: NavSection,
      nextProjectId: string | null = activeProjectIdRef.current,
      replace = false,
      nextScriptsTab: ScriptsTab = scriptsTabRef.current
    ) => {
      setActiveNav(nextSection);
      setActiveProjectId(nextProjectId);
      setScriptsTab(nextScriptsTab);
      setMobileMenuOpen(false);
      if (nextSection !== 'workspace') {
        setTranscriptionBanner(null);
      }
      if (typeof window !== 'undefined') {
        try {
          window.sessionStorage.setItem(
            ROUTE_STORAGE_KEY,
            JSON.stringify({
              section: nextSection,
              scriptsTab: nextScriptsTab,
              projectId: nextProjectId,
            })
          );
        } catch {
          // Ignore sessionStorage errors
        }
        const url = new URL(window.location.href);
        url.searchParams.set('section', nextSection);
        if (nextSection === 'scripts') {
          url.searchParams.set('tab', nextScriptsTab);
        } else {
          url.searchParams.delete('tab');
        }
        if (nextProjectId && nextSection === 'workspace') {
          url.searchParams.set('projectId', nextProjectId);
        } else {
          url.searchParams.delete('projectId');
        }
        const stateObj = {
          nav: nextSection,
          scriptsTab: nextScriptsTab,
          projectId: nextProjectId,
        };
        if (replace) {
          window.history.replaceState(stateObj, '', url.toString());
        } else {
          window.history.pushState(stateObj, '', url.toString());
        }
      }
    },
    []
  );

  // Sync SPA browser Back / Forward buttons cleanly without losing auth session
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const initUrl = new URL(window.location.href);
    initUrl.searchParams.set('section', initialRoute.section);
    if (initialRoute.section === 'scripts') {
      initUrl.searchParams.set('tab', initialRoute.scriptsTab);
    } else {
      initUrl.searchParams.delete('tab');
    }
    if (initialRoute.projectId && initialRoute.section === 'workspace') {
      initUrl.searchParams.set('projectId', initialRoute.projectId);
    }
    window.history.replaceState(
      {
        nav: initialRoute.section,
        scriptsTab: initialRoute.scriptsTab,
        projectId: initialRoute.projectId,
      },
      '',
      initUrl.toString()
    );

    const handlePopState = (ev: PopStateEvent) => {
      const state = ev.state as
        | { nav?: string; scriptsTab?: ScriptsTab; projectId?: string | null }
        | null;
      if (state?.nav) {
        const resolvedNav: NavSection =
          state.nav === 'work'
            ? 'scripts'
            : VALID_NAV_SECTIONS.includes(state.nav as NavSection)
              ? (state.nav as NavSection)
              : 'dashboard';
        const resolvedTab: ScriptsTab =
          state.nav === 'work' || state.scriptsTab === 'work'
            ? 'work'
            : 'scripts';
        setActiveNav(resolvedNav);
        setScriptsTab(resolvedTab);
        if (state.projectId !== undefined) {
          setActiveProjectId(state.projectId);
        }
        try {
          window.sessionStorage.setItem(
            ROUTE_STORAGE_KEY,
            JSON.stringify({
              section: resolvedNav,
              scriptsTab: resolvedTab,
              projectId: state.projectId ?? null,
            })
          );
        } catch {
          // Ignore
        }
        return;
      }
      const params = new URLSearchParams(window.location.search);
      const rawSection = params.get('section');
      const rawTab = params.get('tab');
      const urlProjId = params.get('projectId');
      if (rawSection === 'work') {
        setActiveNav('scripts');
        setScriptsTab('work');
      } else if (
        rawSection &&
        VALID_NAV_SECTIONS.includes(rawSection as NavSection)
      ) {
        setActiveNav(rawSection as NavSection);
        setScriptsTab(rawTab === 'work' ? 'work' : 'scripts');
        if (urlProjId) setActiveProjectId(urlProjId);
      } else {
        setActiveNav('dashboard');
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [initialRoute.projectId, initialRoute.scriptsTab, initialRoute.section]);

  // Close script review popup menu when clicking outside or pressing Escape
  useEffect(() => {
    if (!reviewMenuProjectId) return;
    const handlePointerDown = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target && !target.closest('[data-review-menu-root]')) {
        setReviewMenuProjectId(null);
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setReviewMenuProjectId(null);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [reviewMenuProjectId]);

  const loadOverview = useCallback(
    async (options?: { silent?: boolean }) => {
      if (!user) return;
      if (!options?.silent) {
        setIsLoadingData(true);
      }
      setGlobalError(null);
      try {
        const [meRes, projRes] = await Promise.all([
          apiFetch('/api/me'),
          apiFetch('/api/projects'),
        ]);
        if (!meRes.ok || !projRes.ok) {
          const failedRes = !meRes.ok ? meRes : projRes;
          const errBody = await failedRes.json().catch(() => ({}));
          throw new Error(
            errBody.error || 'Failed to load VoiceScript Studio workspace.'
          );
        }
        const meData: DashboardPayload = await meRes.json();
        const projData: { projects: ProjectSummary[] } = await projRes.json();

        setDashboard(meData);
        setProjects(projData.projects);
        setSettingsName(meData.profile.displayName || '');
        setSettingsLang(meData.profile.preferredLanguage || 'auto');

        if (
          !activeProjectIdRef.current &&
          projData.projects.length > 0 &&
          activeNavRef.current !== 'record'
        ) {
          setActiveProjectId(projData.projects[0].id);
        }
      } catch (err: unknown) {
        if (!options?.silent) {
          setGlobalError(
            err instanceof Error ? err.message : 'Unable to connect to studio.'
          );
        }
      } finally {
        if (!options?.silent) {
          setIsLoadingData(false);
        }
      }
    },
    [user, apiFetch]
  );

  const loadProjectWorkspace = useCallback(
    async (projectId: string, options?: { silent?: boolean }) => {
      if (!user || !projectId) return;
      const isDifferentProject =
        !workspaceRef.current || workspaceRef.current.project.id !== projectId;
      if (!options?.silent && isDifferentProject) {
        setIsLoadingWorkspace(true);
      }
      try {
        const res = await apiFetch(`/api/projects/${projectId}`);
        if (!res.ok) throw new Error('Unable to load script project.');
        const data: ProjectWorkspaceData = await res.json();
        setWorkspace(data);
      } catch (err: unknown) {
        if (!options?.silent) {
          setGlobalError(
            err instanceof Error ? err.message : 'Unable to open project.'
          );
        }
      } finally {
        if (!options?.silent && isDifferentProject) {
          setIsLoadingWorkspace(false);
        }
      }
    },
    [user, apiFetch]
  );

  useEffect(() => {
    if (user) {
      loadOverview();
    } else {
      setDashboard(null);
      setProjects([]);
      setWorkspace(null);
      setActiveProjectId(null);
    }
  }, [user, loadOverview]);

  useEffect(() => {
    if (user && activeProjectId) {
      loadProjectWorkspace(activeProjectId, {
        silent: activeNavRef.current === 'record',
      });
    }
  }, [user, activeProjectId, loadProjectWorkspace]);

  const openProjectWorkspace = async (
    projectId: string,
    targetSection: NavSection = 'workspace'
  ) => {
    navigateTo(targetSection, projectId);
    await loadProjectWorkspace(projectId);
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsCreatingProject(true);
    setGlobalError(null);
    try {
      const res = await apiFetch('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: newTitle.trim() || 'Untitled Script',
          description: newDescription.trim(),
          languageMode: newLang,
          platformFormat: newPlatform,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to create script.');
      setNewTitle('');
      setNewDescription('');
      setNewScriptModalOpen(false);
      await loadOverview();
      await openProjectWorkspace(data.project.id, 'workspace');
    } catch (err: unknown) {
      setGlobalError(
        err instanceof Error ? err.message : 'Unable to create script.'
      );
    } finally {
      setIsCreatingProject(false);
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    try {
      const res = await apiFetch(`/api/projects/${projectId}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Unable to delete project.');
      setConfirmDeleteProjectId(null);
      if (activeProjectId === projectId) {
        setActiveProjectId(null);
        setWorkspace(null);
      }
      await loadOverview();
    } catch (err: unknown) {
      setGlobalError(
        err instanceof Error ? err.message : 'Unable to delete project.'
      );
    }
  };

  const handleSelectScriptReview = async (
    project: ProjectSummary,
    decision: 'ACCEPTED' | 'REJECTED'
  ) => {
    setReviewMenuProjectId(null);
    setIsUpdatingReview(true);
    setGlobalError(null);
    try {
      const res = await apiFetch(`/api/projects/${project.id}/review`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: decision }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Unable to update script status.');
      }

      const updatedProj = {
        ...project,
        status: data.project.status,
        selectedDate: data.project.selectedDate ?? null,
        reminderScheduledAt: data.project.reminderScheduledAt ?? null,
        reminderStatus: data.project.reminderStatus ?? 'none',
      };
      setProjects((prev) =>
        prev.map((item) => (item.id === project.id ? updatedProj : item))
      );

      if (decision === 'ACCEPTED') {
        const minTomorrow = getTomorrowKolkataDateStr();
        const existingFuture =
          updatedProj.selectedDate && updatedProj.selectedDate >= minTomorrow
            ? updatedProj.selectedDate
            : minTomorrow;
        setDatePickerProject(updatedProj);
        setCompletionDateDraft(existingFuture);
        setDatePickerError(null);
      }

      await loadOverview();
    } catch (err: unknown) {
      setGlobalError(
        err instanceof Error ? err.message : 'Unable to update script status.'
      );
    } finally {
      setIsUpdatingReview(false);
    }
  };

  const handleSaveCompletionDate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!datePickerProject) return;
    setDatePickerError(null);

    const minTomorrow = getTomorrowKolkataDateStr();
    if (!completionDateDraft || completionDateDraft < minTomorrow) {
      setDatePickerError('Please select a future Completion / Submission Date.');
      return;
    }

    setIsUpdatingReview(true);
    try {
      const res = await apiFetch(
        `/api/projects/${datePickerProject.id}/review`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            status: 'ACCEPTED',
            selectedDate: completionDateDraft,
          }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(
          data.error || 'Unable to save Completion / Submission Date.'
        );
      }

      setDatePickerProject(null);
      await loadOverview();
    } catch (err: unknown) {
      setDatePickerError(
        err instanceof Error
          ? err.message
          : 'Unable to save Completion / Submission Date.'
      );
    } finally {
      setIsUpdatingReview(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingSettings(true);
    setSettingsSavedMsg(false);
    try {
      const res = await apiFetch('/api/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: settingsName,
          preferredLanguage: settingsLang,
          themePreference: theme,
        }),
      });
      if (!res.ok) throw new Error('Failed to save settings.');
      setSettingsSavedMsg(true);
      await loadOverview();
    } catch (err: unknown) {
      setGlobalError(
        err instanceof Error ? err.message : 'Unable to save settings.'
      );
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handleLogoFileSelected = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setBrandingSuccessMsg(null);
    setBrandingErrorMsg(null);
    try {
      await uploadLogo(file);
      setBrandingSuccessMsg(
        'Logo uploaded and applied across the header, login page, dashboard, favicon, and app icon.'
      );
    } catch (err: unknown) {
      setBrandingErrorMsg(
        err instanceof Error ? err.message : 'Unable to upload studio logo.'
      );
    }
  };

  const handleResetLogo = async () => {
    setBrandingSuccessMsg(null);
    setBrandingErrorMsg(null);
    try {
      await resetLogo();
      setBrandingSuccessMsg('Restored your initial studio logo.');
    } catch (err: unknown) {
      setBrandingErrorMsg(
        err instanceof Error ? err.message : 'Unable to restore studio logo.'
      );
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-slate-50 dark:bg-slate-950">
        <img
          src={branding.logoUrl}
          alt="VoiceScript Studio Logo"
          className="h-14 w-auto max-w-[180px] object-contain"
        />
        <div className="flex items-center gap-3 text-sm font-medium text-slate-600 dark:text-slate-300">
          <Loader2 className="h-5 w-5 animate-spin text-indigo-600" />
          <span>Loading VoiceScript Studio...</span>
        </div>
      </div>
    );
  }

  // Sign-In Gate
  if (!user) {
    return (
      <div className="flex min-h-screen flex-col bg-slate-50 dark:bg-slate-950">
        <header className="flex items-center justify-between gap-8 border-b border-slate-200 bg-white px-6 py-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center gap-3 shrink-0">
            <img
              src={branding.logoUrl}
              alt="VoiceScript Studio Logo"
              className="h-9 w-auto max-w-[140px] object-contain shrink-0"
            />
            <span className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap">
              VoiceScript Studio
            </span>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <PWAInstallButton />
            <button
              type="button"
              onClick={toggleTheme}
              aria-label="Toggle color theme"
              className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              {theme === 'dark' ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </button>
          </div>
        </header>

        <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col justify-center px-6 py-12">
          <div className="grid grid-cols-1 items-center gap-12 lg:grid-cols-12">
            <div className="lg:col-span-7">
              <div className="mb-5 flex items-center">
                <img
                  src={branding.logoUrl}
                  alt="VoiceScript Studio"
                  className="h-14 w-auto max-w-[200px] object-contain"
                />
              </div>
              <p className="text-xs font-semibold tracking-wide text-indigo-600 dark:text-indigo-400">
                Malayalam &amp; English Voice-to-Script Workspace
              </p>
              <h1 className="mt-3 text-balance text-3xl font-bold tracking-tight text-slate-900 sm:text-4xl dark:text-slate-100">
                Turn spoken Malayalam and English into production-ready scripts.
              </h1>
              <p className="mt-4 max-w-xl text-base leading-relaxed text-slate-600 dark:text-slate-300">
                Record live speech or upload audio, preserve your verbatim
                original transcript, review lossless spelling and grammar
                suggestions, organize scenes for YouTube or Reels, and export
                clean DOCX, PDF, and TXT documents.
              </p>

              <div className="mt-8 flex flex-wrap items-center gap-4">
                <button
                  type="button"
                  onClick={signInWithGoogle}
                  className="inline-flex items-center gap-2.5 rounded-lg bg-indigo-600 px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-indigo-700"
                >
                  Continue with Google
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>

              {authError && (
                <div className="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
                  {authError}
                </div>
              )}
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900 lg:col-span-5">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Built for Bilingual Creators
              </h2>
              <div className="mt-4 space-y-4 text-sm">
                <div className="border-b border-slate-100 pb-3 dark:border-slate-800">
                  <p className="font-medium text-slate-900 dark:text-slate-100">
                    Verbatim Malayalam + English Transcription
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    Speech stays in the exact language spoken without unwanted
                    translation.
                  </p>
                </div>
                <div className="border-b border-slate-100 pb-3 dark:border-slate-800">
                  <p className="font-medium text-slate-900 dark:text-slate-100">
                    Lossless Proofreading Controls
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    Accept or reject every spelling, punctuation, and spacing
                    suggestion individually.
                  </p>
                </div>
                <div>
                  <p className="font-medium text-slate-900 dark:text-slate-100">
                    Scene Manager &amp; Unicode Exports
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    Organize scenes for Reels, Shorts, or YouTube and download
                    DOCX, PDF, and TXT.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </main>
        <OfflineBanner />
      </div>
    );
  }

  const filteredProjects = projects.filter((p) =>
    p.title.toLowerCase().includes(scriptSearch.trim().toLowerCase())
  );

  const currentBreadcrumb =
    activeNav === 'workspace' && workspace
      ? `My Scripts / ${workspace.project.title}`
      : activeNav === 'scripts'
        ? scriptsTab === 'work'
          ? 'My Scripts / My Work'
          : 'My Scripts / Scripts'
        : NAV_ITEMS.find((n) => n.id === activeNav)?.label || 'Dashboard';

  return (
    <div className="flex min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="hidden w-64 shrink-0 flex-col border-r border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 lg:flex">
        <div className="flex h-16 items-center gap-3 border-b border-slate-200 px-5 dark:border-slate-800">
          <img
            src={branding.logoUrl}
            alt="VoiceScript Studio Logo"
            className="h-9 w-auto max-w-[120px] object-contain shrink-0"
          />
          <span className="font-display text-base font-bold tracking-tight whitespace-nowrap truncate">
            VoiceScript Studio
          </span>
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive =
              activeNav === item.id ||
              (activeNav === 'workspace' && item.id === 'scripts');
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigateTo(item.id)}
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap ${
                  isActive
                    ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-200 p-4 dark:border-slate-800">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                {dashboard?.profile.displayName || user.displayName || 'Creator'}
              </p>
              <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                {user.email}
              </p>
            </div>
            <button
              type="button"
              onClick={logout}
              title="Sign out"
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-slate-950/50"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 flex w-64 flex-col bg-white dark:bg-slate-900">
            <div className="flex h-16 items-center justify-between gap-2 border-b border-slate-200 px-5 dark:border-slate-800">
              <div className="flex items-center gap-2.5 min-w-0">
                <img
                  src={branding.logoUrl}
                  alt="VoiceScript Studio Logo"
                  className="h-8 w-auto max-w-[110px] object-contain shrink-0"
                />
                <span className="font-display text-base font-bold truncate">
                  VoiceScript Studio
                </span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="rounded-lg p-1.5 text-slate-500"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 space-y-1 p-3">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const isActive = activeNav === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => navigateTo(item.id)}
                    className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium ${
                      isActive
                        ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
                        : 'text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="border-t border-slate-200 p-4 dark:border-slate-800">
              <button
                type="button"
                onClick={logout}
                className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-rose-600 hover:bg-rose-50 dark:text-rose-400"
              >
                <LogOut className="h-4 w-4" />
                Sign Out
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Bar */}
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-4 border-b border-slate-200 bg-white/95 px-4 backdrop-blur sm:px-6 dark:border-slate-800 dark:bg-slate-900/95">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open menu"
              className="rounded-lg p-2 text-slate-600 hover:bg-slate-100 lg:hidden dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <Menu className="h-5 w-5" />
            </button>
            <img
              src={branding.logoUrl}
              alt="VoiceScript Studio Logo"
              className="h-7 w-auto max-w-[96px] object-contain shrink-0"
            />
            <div className="truncate text-sm font-medium text-slate-600 dark:text-slate-300">
              <span className="hidden sm:inline text-slate-400">
                VoiceScript Studio /{' '}
              </span>
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                {currentBreadcrumb}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <PWAInstallButton />
            <button
              type="button"
              onClick={toggleTheme}
              aria-label="Toggle theme"
              className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              {theme === 'dark' ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setNewScriptModalOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              New Script
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 lg:p-8">
          {globalError && (
            <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200">
              <span>{globalError}</span>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => loadOverview()}
                  className="rounded-md bg-rose-700 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-800"
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={() => setGlobalError(null)}
                  className="text-xs font-medium underline"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {/* 1. DASHBOARD */}
          {activeNav === 'dashboard' && (
            <div className="mx-auto max-w-6xl space-y-8">
              {/* Quick Actions & Overview */}
              <div className="flex flex-wrap items-end justify-between gap-4">
                <div className="flex items-center gap-4">
                  <img
                    src={branding.logoUrl}
                    alt="VoiceScript Studio Logo"
                    className="h-12 w-auto max-w-[160px] object-contain shrink-0"
                  />
                  <div>
                    <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
                      Studio Dashboard
                    </h1>
                    <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                      Speak Malayalam or English live into the editor, review
                      lossless grammar fixes, and organize scenes.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      setWorkspace(null);
                      navigateTo('record', null);
                    }}
                    className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 whitespace-nowrap shrink-0"
                  >
                    <Mic className="h-3.5 w-3.5" />
                    Start Live Dictation
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setWorkspace(null);
                      navigateTo('manual', null);
                    }}
                    className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
                  >
                    <Keyboard className="h-3.5 w-3.5" />
                    Manual Text Input
                  </button>
                  <button
                    type="button"
                    onClick={() => navigateTo('upload')}
                    className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    Upload Audio
                  </button>
                </div>
              </div>

              {/* KPI Strip */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                  <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Total Scripts
                  </p>
                  <p className="font-mono-tabular mt-2 text-3xl font-bold text-slate-900 dark:text-slate-100">
                    {isLoadingData ? '—' : dashboard?.stats.totalScripts ?? 0}
                  </p>
                </div>
                <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                  <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Total Recordings
                  </p>
                  <p className="font-mono-tabular mt-2 text-3xl font-bold text-slate-900 dark:text-slate-100">
                    {isLoadingData
                      ? '—'
                      : dashboard?.stats.totalRecordings ?? 0}
                  </p>
                </div>
                <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                  <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Document Exports
                  </p>
                  <p className="font-mono-tabular mt-2 text-3xl font-bold text-slate-900 dark:text-slate-100">
                    {isLoadingData ? '—' : dashboard?.stats.totalExports ?? 0}
                  </p>
                </div>
              </div>

              {/* Recently Edited Scripts & Processing History */}
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 lg:col-span-7">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-3 dark:border-slate-800">
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Recently Edited Scripts
                    </h2>
                      <button
                        type="button"
                        onClick={() => navigateTo('scripts', activeProjectId, false, 'scripts')}
                        className="text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                      >
                        View All
                      </button>
                    </div>

                    {projects.length === 0 ? (
                      <div className="py-10 text-center">
                        <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                          No scripts created yet
                        </p>
                        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                          Start by recording voice or uploading an audio file.
                        </p>
                        <button
                          type="button"
                          onClick={() => {
                            setWorkspace(null);
                            navigateTo('record', null);
                          }}
                          className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-700"
                        >
                          <Mic className="h-3.5 w-3.5" />
                          Start Live Dictation
                        </button>
                      </div>
                  ) : (
                    <div className="divide-y divide-slate-100 dark:divide-slate-800">
                      {projects.slice(0, 6).map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => openProjectWorkspace(p.id)}
                          className="flex w-full items-center justify-between gap-4 py-3.5 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/50"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
                              {p.title}
                            </p>
                            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                              {PLATFORM_OPTIONS.find(
                                (o) => o.value === p.platformFormat
                              )?.label || p.platformFormat}{' '}
                              · {p.detectedLanguage || p.languageMode} ·{' '}
                              <span className="tabular-nums">
                                {p.wordCount || 0} words
                              </span>{' '}
                              ·{' '}
                              <span className="tabular-nums">
                                {p.sceneCount || 0} scenes
                              </span>
                            </p>
                          </div>
                          <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900 lg:col-span-5">
                  <div className="border-b border-slate-100 pb-3 dark:border-slate-800">
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Audio Processing History
                    </h2>
                  </div>

                  {!dashboard || dashboard.processingHistory.length === 0 ? (
                    <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
                      Uploaded files and microphone recordings will appear here
                      with transcription status.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-100 dark:divide-slate-800">
                      {dashboard.processingHistory.map((rec) => (
                        <div
                          key={rec.id}
                          className="flex items-center justify-between gap-3 py-3 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="truncate font-medium text-slate-800 dark:text-slate-200">
                              {rec.title}
                            </p>
                            <p className="font-mono-tabular text-[11px] text-slate-500 dark:text-slate-400">
                              {rec.sourceType === 'microphone'
                                ? 'Mic'
                                : 'Upload'}{' '}
                              · {Math.round(rec.durationSeconds)}s ·{' '}
                              {new Date(rec.createdAt).toLocaleDateString(
                                'en-IN'
                              )}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => openProjectWorkspace(rec.projectId)}
                            className={`font-medium shrink-0 hover:underline ${
                              rec.status === 'transcribed'
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : rec.status === 'error'
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : 'text-indigo-600 dark:text-indigo-400'
                            }`}
                          >
                            {rec.status}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 2. LIVE DICTATION (VOICE INPUT) */}
          {activeNav === 'record' && (
            <div className="mx-auto max-w-6xl space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
                    Script Writing &amp; Voice Dictation
                  </h1>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    Type manually with your keyboard anytime, or enable Voice
                    Typing to speak in Malayalam, English, or mixed speech.
                  </p>
                </div>
                {projects.length > 0 && (
                  <select
                    value={activeProjectId || ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (!val) {
                        setActiveProjectId(null);
                        setWorkspace(null);
                      } else {
                        setActiveProjectId(val);
                      }
                    }}
                    className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  >
                    <option value="">+ Start New Script Session</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        Continue: {p.title}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <LiveDictationPanel
                projectId={activeProjectId}
                defaultVoiceTypingEnabled={true}
                initialTitle={workspace?.project.title}
                initialLanguageMode={workspace?.project.languageMode}
                initialPlatformFormat={workspace?.project.platformFormat}
                transcript={activeProjectId ? workspace?.transcript || null : null}
                corrections={activeProjectId ? workspace?.corrections || [] : []}
                recordings={activeProjectId ? workspace?.recordings || [] : []}
                onProjectCreated={async (newProjId) => {
                  setActiveProjectId(newProjId);
                  await loadOverview({ silent: true });
                }}
                onRefresh={async () => {
                  if (activeProjectIdRef.current) {
                    await loadProjectWorkspace(activeProjectIdRef.current, {
                      silent: true,
                    });
                  }
                  await loadOverview({ silent: true });
                }}
              />
            </div>
          )}

          {/* 2B. MANUAL TEXT INPUT */}
          {activeNav === 'manual' && (
            <ManualTextInputPanel
              projects={projects}
              onRefresh={async () => {
                await loadOverview({ silent: true });
              }}
              onNavigateScenes={(projId) => {
                openProjectWorkspace(projId, 'scenes');
              }}
            />
          )}

          {/* 3. UPLOAD AUDIO */}
          {activeNav === 'upload' && (
            <VoiceRecorderPanel
              mode="upload"
              projects={projects}
              onSuccessNavigate={async (projId, meta) => {
                await loadOverview();
                await openProjectWorkspace(projId, 'workspace');
                if (meta?.transcribed) {
                  setTranscriptionBanner(
                    `Audio transcribed successfully${
                      meta.wordCount ? ` (${meta.wordCount} words)` : ''
                    }! The complete transcript is now loaded in your Script Editor.`
                  );
                }
              }}
            />
          )}

          {/* 4. MY SCRIPTS (Single menu item with two separate tabs: Scripts & My Work) */}
          {activeNav === 'scripts' && (
            <div className="mx-auto max-w-6xl space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4 dark:border-slate-800">
                <div>
                  <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
                    My Scripts
                  </h1>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    Manage your script projects and personal work tasks in two
                    independent sections.
                  </p>
                </div>

                {/* Segmented Tab Switcher: [Scripts] [My Work] */}
                <div
                  role="tablist"
                  aria-label="My Scripts sections"
                  className="inline-flex rounded-xl border border-slate-200 bg-slate-100/80 p-1 dark:border-slate-800 dark:bg-slate-900"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={scriptsTab === 'scripts'}
                    onClick={() => navigateTo('scripts', activeProjectId, false, 'scripts')}
                    className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap ${
                      scriptsTab === 'scripts'
                        ? 'bg-white text-indigo-700 shadow-sm dark:bg-slate-800 dark:text-indigo-300'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    <FileText className="h-3.5 w-3.5" />
                    <span>Scripts</span>
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                        scriptsTab === 'scripts'
                          ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300'
                          : 'bg-slate-200/70 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                      }`}
                    >
                      {projects.length}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={scriptsTab === 'work'}
                    onClick={() => navigateTo('scripts', activeProjectId, false, 'work')}
                    className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap ${
                      scriptsTab === 'work'
                        ? 'bg-white text-indigo-700 shadow-sm dark:bg-slate-800 dark:text-indigo-300'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    <ClipboardCheck className="h-3.5 w-3.5" />
                    <span>My Work</span>
                  </button>
                </div>
              </div>

              {scriptsTab === 'scripts' ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="relative w-full sm:w-72">
                      <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                      <input
                        type="text"
                        value={scriptSearch}
                        onChange={(e) => setScriptSearch(e.target.value)}
                        placeholder="Search scripts..."
                        className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>

                    <button
                      type="button"
                      onClick={() => setNewScriptModalOpen(true)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 whitespace-nowrap shrink-0"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Create New Script
                    </button>
                  </div>

                  {filteredProjects.length === 0 ? (
                <div className="rounded-xl border border-slate-200 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
                  <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                    No matching scripts found
                  </p>
                  <button
                    type="button"
                    onClick={() => setNewScriptModalOpen(true)}
                    className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-700"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Create New Script
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                  {filteredProjects.map((p) => {
                    const normalizedStatus =
                      p.status === 'ACCEPTED' || p.status === 'REJECTED'
                        ? p.status
                        : 'PENDING';
                    return (
                      <div
                        key={p.id}
                        className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
                      >
                        <div>
                          <div className="flex items-start justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => openProjectWorkspace(p.id)}
                              className="text-left text-base font-semibold text-slate-900 hover:text-indigo-600 dark:text-slate-100 dark:hover:text-indigo-400"
                            >
                              {p.title}
                            </button>
                            <div
                              className="relative flex items-center gap-1 shrink-0"
                              data-review-menu-root
                            >
                              <button
                                type="button"
                                disabled={isUpdatingReview}
                                onClick={() =>
                                  setReviewMenuProjectId((prev) =>
                                    prev === p.id ? null : p.id
                                  )
                                }
                                title="Accept or Reject script"
                                aria-label="Accept or Reject script"
                                className="rounded-md p-1 text-emerald-600 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-950/40"
                              >
                                <Check className="h-4 w-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteProjectId(p.id)}
                                title="Delete script"
                                aria-label="Delete script"
                                className="rounded-md p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/40"
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>

                              {reviewMenuProjectId === p.id && (
                                <div className="absolute right-0 top-8 z-30 w-36 rounded-lg border border-slate-200 bg-white p-1 shadow-lg dark:border-slate-700 dark:bg-slate-800">
                                  <button
                                    type="button"
                                    disabled={isUpdatingReview}
                                    onClick={() =>
                                      handleSelectScriptReview(p, 'ACCEPTED')
                                    }
                                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-emerald-700 hover:bg-emerald-50 dark:text-emerald-300 dark:hover:bg-emerald-950/50"
                                  >
                                    <span>✓ Accept</span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isUpdatingReview}
                                    onClick={() =>
                                      handleSelectScriptReview(p, 'REJECTED')
                                    }
                                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-rose-700 hover:bg-rose-50 dark:text-rose-300 dark:hover:bg-rose-950/50"
                                  >
                                    <span>✕ Reject</span>
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>

                          <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                            {PLATFORM_OPTIONS.find(
                              (o) => o.value === p.platformFormat
                            )?.label || p.platformFormat}{' '}
                            · {p.detectedLanguage || p.languageMode}
                          </p>

                          <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px]">
                            <span
                              className={`rounded px-2 py-0.5 font-semibold uppercase tracking-wide ${
                                normalizedStatus === 'ACCEPTED'
                                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                                  : normalizedStatus === 'REJECTED'
                                    ? 'bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300'
                                    : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                              }`}
                            >
                              {normalizedStatus}
                            </span>

                            {normalizedStatus === 'ACCEPTED' &&
                              (p.selectedDate ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDatePickerProject(p);
                                    setCompletionDateDraft(p.selectedDate || '');
                                    setDatePickerError(null);
                                  }}
                                  title="Edit Completion / Submission Date"
                                  className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50/70 px-2 py-0.5 font-medium text-emerald-800 hover:bg-emerald-100 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200"
                                >
                                  <Calendar className="h-3 w-3" />
                                  <span>
                                    {formatScriptDateLabel(p.selectedDate)}
                                  </span>
                                  <Edit3 className="h-2.5 w-2.5 opacity-75" />
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDatePickerProject(p);
                                    setCompletionDateDraft(
                                      getTomorrowKolkataDateStr()
                                    );
                                    setDatePickerError(null);
                                  }}
                                  className="inline-flex items-center gap-1 rounded border border-indigo-200 bg-indigo-50 px-2 py-0.5 font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-300"
                                >
                                  <Calendar className="h-3 w-3" />
                                  Set Completion / Submission Date
                                </button>
                              ))}
                          </div>

                          {normalizedStatus === 'ACCEPTED' && p.selectedDate && (
                            <p className="mt-1.5 flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                              <Bell className="h-3 w-3 text-indigo-500" />
                              {p.reminderStatus === 'sent'
                                ? '1-day advance reminder sent'
                                : p.reminderStatus === 'past_skipped'
                                  ? '1-day advance reminder window passed'
                                  : 'Reminder: Day before at 9:00 AM IST'}
                            </p>
                          )}

                          <p className="font-mono-tabular mt-3 text-xs text-slate-600 dark:text-slate-300">
                            {p.wordCount || 0} words · {p.sceneCount || 0} scenes
                            · {p.recordingCount || 0} audio files
                          </p>
                        </div>

                        {confirmDeleteProjectId === p.id ? (
                          <div className="mt-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-100">
                            <p className="font-medium">
                              Delete this script and all its audio files?
                            </p>
                            <div className="mt-2 flex gap-2">
                              <button
                                type="button"
                                onClick={() => handleDeleteProject(p.id)}
                                className="rounded-md bg-rose-600 px-2.5 py-1 font-medium text-white"
                              >
                                Delete
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteProjectId(null)}
                                className="rounded-md border border-rose-300 px-2.5 py-1 font-medium"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="mt-5 flex items-center justify-between border-t border-slate-100 pt-3 text-xs dark:border-slate-800">
                            <span className="font-mono-tabular text-slate-400">
                              {new Date(p.updatedAt).toLocaleDateString('en-IN')}
                            </span>
                            <button
                              type="button"
                              onClick={() => openProjectWorkspace(p.id)}
                              className="inline-flex items-center gap-1 font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
                            >
                              <FolderOpen className="h-3.5 w-3.5" />
                              Open Studio
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                  )}
                </>
              ) : (
                <MyWorkPanel embedded />
              )}
            </div>
          )}

          {/* WORKSPACE (Script Editor + Audio + Scenes for active project) */}
          {activeNav === 'workspace' && (
            <div className="mx-auto max-w-6xl space-y-6">
              {isLoadingWorkspace || !workspace ? (
                <div className="flex items-center justify-center py-16 text-sm text-slate-500">
                  <Loader2 className="mr-2 h-5 w-5 animate-spin text-indigo-600" />
                  Loading script workspace...
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                    <div>
                      <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
                        {workspace.project.title}
                      </h1>
                      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        {PLATFORM_OPTIONS.find(
                          (o) => o.value === workspace.project.platformFormat
                        )?.label || workspace.project.platformFormat}{' '}
                        · Language:{' '}
                        {workspace.transcript?.detectedLanguage ||
                          workspace.project.languageMode}{' '}
                        · Status: {workspace.project.status}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => navigateTo('scenes')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        <Film className="h-3.5 w-3.5" />
                        Scene Manager ({workspace.scenes.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => navigateTo('export')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Export Script
                      </button>
                    </div>
                  </div>

                  {transcriptionBanner && (
                    <div
                      role="status"
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs font-medium text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200"
                    >
                      <span>{transcriptionBanner}</span>
                      <button
                        type="button"
                        onClick={() => setTranscriptionBanner(null)}
                        className="rounded px-2 py-1 text-[11px] font-semibold hover:bg-emerald-100 dark:hover:bg-emerald-900/50"
                      >
                        Dismiss
                      </button>
                    </div>
                  )}

                  {/* Live Dictation + Script Editor + Sentence Proofreading */}
                  <LiveDictationPanel
                    projectId={workspace.project.id}
                    defaultVoiceTypingEnabled={false}
                    initialTitle={workspace.project.title}
                    initialLanguageMode={workspace.project.languageMode}
                    initialPlatformFormat={workspace.project.platformFormat}
                    transcript={workspace.transcript}
                    corrections={workspace.corrections}
                    recordings={workspace.recordings}
                    onRefresh={async () => {
                      await loadProjectWorkspace(workspace.project.id, {
                        silent: true,
                      });
                      await loadOverview({ silent: true });
                    }}
                  />

                  {/* Uploaded Audio Clips (Secondary) */}
                  {workspace.recordings.length > 0 && (
                    <div className="space-y-3">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Uploaded Audio Files ({workspace.recordings.length})
                      </h2>
                      <div className="space-y-2.5">
                        {workspace.recordings.map((rec) => (
                          <AudioRecordingItem
                            key={rec.id}
                            recording={rec}
                            hasExistingTranscript={!!workspace.transcript}
                            onChanged={async () => {
                              await loadProjectWorkspace(workspace.project.id);
                              await loadOverview();
                            }}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* 5. SCENE MANAGER */}
          {activeNav === 'scenes' && (
            <div className="mx-auto max-w-6xl space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
                    Scene Manager
                  </h1>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    AI scene separation, platform formatting, and manual scene
                    editing.
                  </p>
                </div>

                {projects.length > 0 && (
                  <select
                    value={activeProjectId || ''}
                    onChange={(e) => setActiveProjectId(e.target.value)}
                    className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  >
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.title}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {workspace ? (
                <SceneManagerPanel
                  project={workspace.project}
                  hasTranscript={!!workspace.transcript}
                  scenes={workspace.scenes}
                  onUpdated={async () => {
                    await loadProjectWorkspace(workspace.project.id);
                    await loadOverview();
                  }}
                />
              ) : (
                <div className="rounded-xl border border-slate-200 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
                  <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                    Create or select a script to manage scenes
                  </p>
                </div>
              )}
            </div>
          )}

          {/* 6. EXPORT CENTER */}
          {activeNav === 'export' && (
            <div className="mx-auto max-w-6xl">
              <ExportCenterPanel
                projects={projects}
                activeProject={workspace?.project || null}
                transcript={workspace?.transcript || null}
                scenes={workspace?.scenes || []}
                exportHistory={workspace?.exports || []}
                onSelectProject={(id) => setActiveProjectId(id)}
                onRefresh={async () => {
                  if (activeProjectId) {
                    await loadProjectWorkspace(activeProjectId);
                  }
                  await loadOverview();
                }}
              />
            </div>
          )}

          {/* 7. SETTINGS */}
          {activeNav === 'settings' && (
            <div className="mx-auto max-w-3xl space-y-6">
              {/* Studio Branding & Logo */}
              <div className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                      Branding &amp; Custom Logo
                    </h2>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      Upload your own logo (PNG, JPG, SVG, or WEBP). Your exact
                      image is preserved in its original aspect ratio across the
                      header, login page, dashboard, browser favicon, and app
                      icon.
                    </p>
                  </div>
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    <ImageIcon className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                    {branding.isCustom ? 'Custom Uploaded Logo' : 'Active Studio Logo'}
                  </span>
                </div>

                <div className="mt-5 flex flex-col gap-5 sm:flex-row sm:items-center">
                  <div className="flex h-28 w-full shrink-0 items-center justify-center rounded-xl border border-dashed border-slate-300 bg-slate-50 p-4 sm:w-48 dark:border-slate-700 dark:bg-slate-950">
                    <img
                      src={branding.logoUrl}
                      alt="Current Studio Logo"
                      className="max-h-20 w-auto max-w-full object-contain"
                    />
                  </div>

                  <div className="flex-1 space-y-3">
                    <div className="text-xs text-slate-600 dark:text-slate-300">
                      <p className="font-medium text-slate-900 dark:text-slate-100">
                        {branding.originalFilename}
                      </p>
                      <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        Format:{' '}
                        {branding.mimeType.replace('image/', '').toUpperCase().replace('+XML', '')}
                        {branding.width && branding.height
                          ? ` • ${branding.width} × ${branding.height} px`
                          : ''}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      <input
                        ref={logoFileInputRef}
                        type="file"
                        accept=".png,.jpg,.jpeg,.svg,.webp,image/png,image/jpeg,image/svg+xml,image/webp"
                        onChange={handleLogoFileSelected}
                        className="hidden"
                      />
                      <button
                        type="button"
                        disabled={isUploadingLogo}
                        onClick={() => logoFileInputRef.current?.click()}
                        className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 disabled:opacity-50"
                      >
                        {isUploadingLogo ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Upload className="h-3.5 w-3.5" />
                        )}
                        {isUploadingLogo ? 'Uploading Logo...' : 'Upload Logo'}
                      </button>

                      {branding.isCustom && (
                        <button
                          type="button"
                          disabled={isUploadingLogo}
                          onClick={handleResetLogo}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          Restore Initial Logo
                        </button>
                      )}
                    </div>

                    {brandingSuccessMsg && (
                      <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
                        {brandingSuccessMsg}
                      </p>
                    )}
                    {brandingErrorMsg && (
                      <p className="text-xs font-medium text-rose-600 dark:text-rose-400">
                        {brandingErrorMsg}
                      </p>
                    )}
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
                <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                  Studio Settings
                </h1>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Manage your profile, default language preference, theme, and
                  PWA installation.
                </p>

                <form onSubmit={handleSaveSettings} className="mt-6 space-y-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Display Name
                    </label>
                    <input
                      type="text"
                      value={settingsName}
                      onChange={(e) => setSettingsName(e.target.value)}
                      className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Account Email
                    </label>
                    <input
                      type="text"
                      disabled
                      value={user.email || ''}
                      className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Default Transcription Language
                    </label>
                    <select
                      value={settingsLang}
                      onChange={(e) =>
                        setSettingsLang(e.target.value as LanguageMode)
                      }
                      className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                    >
                      {LANGUAGE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Appearance Theme
                    </label>
                    <div className="mt-1.5 flex gap-2">
                      <button
                        type="button"
                        onClick={() => setTheme('light')}
                        className={`rounded-lg border px-4 py-2 text-xs font-medium ${
                          theme === 'light'
                            ? 'border-indigo-600 bg-indigo-600 text-white'
                            : 'border-slate-200 text-slate-700 dark:border-slate-700 dark:text-slate-300'
                        }`}
                      >
                        Light Theme
                      </button>
                      <button
                        type="button"
                        onClick={() => setTheme('dark')}
                        className={`rounded-lg border px-4 py-2 text-xs font-medium ${
                          theme === 'dark'
                            ? 'border-indigo-600 bg-indigo-600 text-white'
                            : 'border-slate-200 text-slate-700 dark:border-slate-700 dark:text-slate-300'
                        }`}
                      >
                        Dark Theme
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between border-t border-slate-100 pt-4 dark:border-slate-800">
                    {settingsSavedMsg ? (
                      <span className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
                        Settings saved to your profile.
                      </span>
                    ) : (
                      <span />
                    )}
                    <button
                      type="submit"
                      disabled={isSavingSettings}
                      className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {isSavingSettings ? 'Saving...' : 'Save Preferences'}
                    </button>
                  </div>
                </form>
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Data Privacy &amp; AI Processing
                </h2>
                <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                  Recorded and uploaded audio files are stored privately under
                  your account and transmitted securely to our server-side AI
                  transcription provider only when you request transcription.
                  Deleting a recording or script permanently removes the audio
                  file and associated database records.
                </p>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Create New Script Modal */}
      {newScriptModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Create New Script Project
              </h2>
              <button
                type="button"
                onClick={() => setNewScriptModalOpen(false)}
                className="rounded-md p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleCreateProject} className="mt-4 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Project Title
                </label>
                <input
                  type="text"
                  required
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="e.g., Malayalam Product Explainer"
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Description (Optional)
                </label>
                <input
                  type="text"
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder="Brief episode or campaign note"
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Spoken Language
                </label>
                <select
                  value={newLang}
                  onChange={(e) => setNewLang(e.target.value as LanguageMode)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  {LANGUAGE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Target Platform
                </label>
                <select
                  value={newPlatform}
                  onChange={(e) =>
                    setNewPlatform(e.target.value as PlatformFormat)
                  }
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  {PLATFORM_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setNewScriptModalOpen(false)}
                  className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isCreatingProject}
                  className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {isCreatingProject ? 'Creating...' : 'Create Script'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Set Completion / Submission Date Modal for Accepted Script */}
      {datePickerProject && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Set Completion / Submission Date
              </h2>
              <button
                type="button"
                onClick={() => setDatePickerProject(null)}
                className="rounded-md p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Script:{' '}
              <strong className="text-slate-800 dark:text-slate-200">
                {datePickerProject.title}
              </strong>
            </p>

            <form onSubmit={handleSaveCompletionDate} className="mt-4 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Set Completion / Submission Date
                </label>
                <input
                  type="date"
                  required
                  min={getTomorrowKolkataDateStr()}
                  value={completionDateDraft}
                  onChange={(e) => setCompletionDateDraft(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
                <p className="mt-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                  An automatic push reminder is scheduled 1 day before this date
                  at 9:00 AM IST.
                </p>
              </div>

              {pushSupported && pushPermission === 'default' && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-2.5 text-xs text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-200">
                  <span>Enable push notifications to receive the reminder.</span>
                  <button
                    type="button"
                    disabled={isSubscribingPush}
                    onClick={enableNotifications}
                    className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700"
                  >
                    {isSubscribingPush ? 'Enabling...' : 'Enable Notifications'}
                  </button>
                </div>
              )}

              {datePickerError && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200">
                  {datePickerError}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setDatePickerProject(null)}
                  className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isUpdatingReview}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {isUpdatingReview && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  )}
                  Save Date
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <OfflineBanner />
    </div>
  );
};

export default function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <BrandingProvider>
          <StudioShell />
        </BrandingProvider>
      </AuthProvider>
    </ThemeProvider>
  );
}
