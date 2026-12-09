// =============================================================================
// Velín — root komponenta + navigace
// =============================================================================
// Strom obrazovek:
//
//   Stack:
//     Gate         — kontrola JWT, rozhoduje kam pokračovat
//     Login        — HolyOS přihlášení (username + heslo)
//     Tabs         — hlavní část po loginu
//       └── MyDay  — dnešní plán
//       └── Chat   — chat (DM + kanály + task chaty)
//       └── Me     — profil + odhlášení
//     TaskDetail   — detail úkolu (stack push z MyDay)
//     ChatThread   — konkrétní chat (stack push z ChatList)
//     NewChat      — výběr kolegy pro nové DM (modal)
//
// Push deep-link: tap na notifikaci s data.channel_id → otevři ChatThread.
// Status bar je světlý (na tmavém pozadí).

import React, { useEffect } from 'react';
import { StatusBar } from 'expo-status-bar';
import {
  NavigationContainer,
  DarkTheme,
  createNavigationContainerRef,
} from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { AppState, Platform, Text, TouchableOpacity, View } from 'react-native';
import * as Updates from 'expo-updates';
import * as Notifications from 'expo-notifications';
import Gate from './screens/Gate';
import Login from './screens/Login';
import MyDay from './screens/MyDay';
import Me from './screens/Me';
import TaskDetail from './screens/TaskDetail';
import ChatList from './screens/ChatList';
import ChatThread from './screens/ChatThread';
import NewChat from './screens/NewChat';
import NotificationsHistory from './screens/NotificationsHistory';
import EveningReflection from './screens/EveningReflection';
import Attendance from './screens/Attendance';
import NewGeoFence from './screens/NewGeoFence';
import SignContract from './screens/SignContract';
import AssistantSettings from './screens/AssistantSettings';
import HomeHub from './screens/HomeHub';
import SupportList from './screens/SupportList';
import SupportThread from './screens/SupportThread';
import SupportSound from './screens/SupportSound';
import Meetings from './screens/Meetings';
import Ads from './screens/Ads';
import AdsWeb from './screens/AdsWeb';
import SalesWeb from './screens/SalesWeb';
import VideoCall from './screens/VideoCall';
import VideoCalls from './screens/VideoCalls';
import SalesStats from './screens/SalesStats';
import MilionarWeb from './screens/MilionarWeb';
import GameAdminWeb from './screens/GameAdminWeb';
import WebStatsWeb from './screens/WebStatsWeb';
import WebInquiriesWeb from './screens/WebInquiriesWeb';
import AdsLive from './screens/AdsLive';
import AdsPage from './screens/AdsPage';
import PayRequest from './screens/PayRequest';
import { colors } from './lib/theme';
import { useSupportAllowed, useSupportUnread } from './lib/support';

// =============================================================================
// OTA Updates — tichá kontrola při startu
// =============================================================================
async function checkForOtaUpdate(): Promise<void> {
  if (!Updates.isEnabled) return;
  try {
    const result = await Updates.checkForUpdateAsync();
    if (result.isAvailable) {
      await Updates.fetchUpdateAsync();
      await Updates.reloadAsync();
    }
  } catch {
    // Tichý fail — bez sítě / EAS výpadek apod.
  }
}

export type RootStackParamList = {
  Gate: undefined;
  Login: undefined;
  Tabs: undefined;
  TaskDetail: { taskId: number };
  AssistantSettings: { callId?: string } | undefined;
  ChatThread: { channelId: string; channelTitle?: string };
  NewChat: undefined;
  EveningReflection: undefined;
  Attendance: undefined;
  NewGeoFence: undefined;
  SignContract: { contractId: number };
  MeProfile: undefined;
  SupportThread: { supporterId: number; title?: string; lm?: boolean };
  LmSupport: { lm?: boolean } | undefined;
  SupportSound: undefined;
  Meetings: undefined;
  Ads: undefined;
  AdsWeb: undefined;
  SalesWeb: undefined;
  VideoCall: { url: string };
  VideoCalls: undefined;
  SalesStats: undefined;
  MilionarWeb: undefined;
  GameAdminWeb: undefined;
  WebStatsWeb: undefined;
  WebInquiriesWeb: undefined;
  AdsLive: undefined;
  AdsPage: { key: string; name: string; color?: string };
  PayRequest: { token: string };
};

export type TabsParamList = {
  MyDay: undefined;
  Chat: undefined;
  Home: undefined;
  Alerts: undefined;
  Me: undefined;
  Support: undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();
const Tabs = createBottomTabNavigator<TabsParamList>();

// =============================================================================
// Navigation ref — pro programové navigování z handlerů mimo komponenty
// =============================================================================
// Push notif handler musí naviovat zvenku React stromu (Notifications API
// nemá přístup k useNavigation). Containerref to umožňuje.
export const navigationRef = createNavigationContainerRef<RootStackParamList>();

// =============================================================================
// Push deep-link — tap na chat_message notifikaci otevře ChatThread
// =============================================================================
// Backend pošle push s data = { channel_id, message_id, type: 'chat_message' }.
// Když uživatel tapne na notifikaci:
//   1) Pokud má channel_id, naviguj na Tabs → ChatThread.
//   2) Pokud app je studeně otevřená (kliknutí z killed state), pomocí
//      getLastNotificationResponseAsync zachytíme i ten případ.
//
// POZOR: Nezasahujeme do navigace dokud Gate nedoběhne — Gate sám rozhodne,
// zda jít na Login (chybí JWT) nebo Tabs. Pak handler navigace.navigate
// pushne ChatThread na zásobník.
function handleNotificationTap(data: any) {
  if (!data || typeof data !== 'object') return;

  // Routing podle typu/kind notifikace:
  // - kind='evening_reflection' (velin-scheduler 16:30) → EveningReflection modal
  // - channel_id (createNotification pro chat_message) → ChatThread
  // - jinak: žádná specifická navigace, jen otevřít app.
  let target: { name: keyof RootStackParamList; params?: any } | null = null;

  if (data.type === 'videocall' && typeof data.url === 'string' && /^https:\/\/(www\.)?laundromats\.eu\/videocall\/agent\//.test(data.url)) {
    // Videohovor z laundromats.eu → rovnou do hovoru ve Velínu (kamera + mikrofon ve WebView)
    target = { name: 'VideoCall', params: { url: data.url } };
  } else if (data.kind === 'evening_reflection' || data.type === 'evening_reflection') {
    target = { name: 'EveningReflection' };
  } else if (data.type === 'pay_request' && typeof data.token === 'string' && data.token) {
    // Žádost o zaplacení dokladu (QR platba) → stránka s QR
    target = { name: 'PayRequest', params: { token: data.token } };
  } else if (data.type === 'assistant_call') {
    // Zmeškaný hovor osobního asistenta → vzkazy s otevřeným konkrétním hovorem
    target = { name: 'AssistantSettings', params: data.call_id != null ? { callId: String(data.call_id) } : undefined };
  } else if (data.type === 'compounder_contract' && data.contract_id != null) {
    target = { name: 'SignContract', params: { contractId: Number(data.contract_id) } };
  } else if (data.type === 'lm_support' && data.account_id != null) {
    // Zpráva od uživatele laundromats.eu do Podpory Laundromats → vlákno v aplikaci LM podpora
    target = { name: 'SupportThread', params: { supporterId: Number(data.account_id), lm: true } };
  } else if (typeof data.link === 'string' && /\/admin\/podpora\?u=(\d+)/.test(data.link)) {
    // Zpráva od zákazníka BS2 do chatu podpory → konkrétní vlákno
    const m = /\/admin\/podpora\?u=(\d+)/.exec(data.link)!;
    target = { name: 'SupportThread', params: { supporterId: Number(m[1]), title: typeof data.title === 'string' ? data.title : undefined } };
  } else if (typeof data.channel_id === 'string' && data.channel_id) {
    target = {
      name: 'ChatThread',
      params: {
        channelId: data.channel_id,
        channelTitle: typeof data.title === 'string' ? data.title : undefined,
      },
    };
  }

  if (!target) return;

  // Počkej, až navigation ref bude ready (Gate doběhl). Lehký retry:
  const tryNavigate = (attempts = 0) => {
    if (!navigationRef.isReady()) {
      if (attempts < 20) {
        setTimeout(() => tryNavigate(attempts + 1), 200);
      }
      return;
    }
    try {
      navigationRef.navigate(target!.name as any, target!.params);
    } catch (e) {
      console.warn('[push] navigate failed:', e);
    }
  };
  tryNavigate();
}

const navTheme = {
  ...DarkTheme,
  colors: {
    ...DarkTheme.colors,
    background: colors.bg,
    card: colors.surface,
    border: colors.border,
    primary: colors.accent,
    text: colors.text,
  },
};

function TabsRoot() {
  // Tomáš a Jan Holý: místo záložky „Já" mají „Podpora" (chat BS2) a profil je nahoře vpravo.
  const supportAllowed = useSupportAllowed();
  const supportUnread = useSupportUnread(supportAllowed);
  // Červený odznak s číslem na ikoně aplikace = počet nepřečtených zpráv podpory (po přečtení zmizí)
  useEffect(() => {
    Notifications.setBadgeCountAsync(supportAllowed ? supportUnread : 0).catch(() => {});
  }, [supportAllowed, supportUnread]);
  const insets = useSafeAreaInsets();
  // Spodní okraj nad systémovými tlačítky. Když by telefon hlásil 0 (některé Samsungy se 3 tlačítky),
  // na Androidu dej jistotu 48 dp, ať lišta nikdy nezůstane pod tlačítky.
  const bottomPad = Platform.OS === 'android' ? Math.max(insets.bottom, 48) : Math.max(insets.bottom, 8);
  return (
    <Tabs.Navigator
      screenOptions={{
        headerShown: supportAllowed,
        headerStyle: { backgroundColor: colors.surface },
        headerTitleStyle: { color: colors.text, fontWeight: '700', fontSize: 17 },
        headerShadowVisible: false,
        headerRight: () => (
          <TouchableOpacity
            onPress={() => navigationRef.isReady() && navigationRef.navigate('MeProfile')}
            hitSlop={10}
            style={{
              width: 34, height: 34, borderRadius: 17, marginRight: 14,
              backgroundColor: colors.surface2, alignItems: 'center', justifyContent: 'center',
            }}
            accessibilityLabel="Můj účet"
          >
            <Text style={{ fontSize: 17 }}>👤</Text>
          </TouchableOpacity>
        ),
        tabBarStyle: {
          backgroundColor: colors.surface,
          borderTopColor: colors.border,
          // Spodní lišta nad systémovými tlačítky Androidu (edge-to-edge) — přičti spodní inset
          height: 56 + bottomPad,
          paddingTop: 6,
          paddingBottom: bottomPad,
        },
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.text2,
        tabBarLabelStyle: { fontSize: 11, fontWeight: '600' },
      }}
    >
      <Tabs.Screen
        name="MyDay"
        component={MyDay}
        options={{
          title: 'Dnes',
          tabBarIcon: ({ color }) => <Text style={{ fontSize: 22, color }}>📅</Text>,
        }}
      />
      <Tabs.Screen
        name="Chat"
        component={ChatList}
        options={{
          title: 'Chat',
          tabBarIcon: ({ color }) => <Text style={{ fontSize: 22, color }}>💬</Text>,
        }}
      />
      <Tabs.Screen
        name="Home"
        component={HomeHub}
        options={{
          title: 'Home',
          headerTitle: 'Moderní HOME',
          // Výrazné kulaté tlačítko uprostřed lišty
          tabBarIcon: ({ focused }) => (
            <View style={{ width: 46, height: 46, borderRadius: 23, marginTop: -14, backgroundColor: focused ? colors.accent : colors.surface2, alignItems: 'center', justifyContent: 'center', borderWidth: 3, borderColor: colors.surface, shadowColor: colors.accent, shadowOpacity: focused ? 0.6 : 0, shadowRadius: 10, elevation: focused ? 6 : 0 }}>
              <Text style={{ fontSize: 22 }}>🏠</Text>
            </View>
          ),
        }}
      />
      <Tabs.Screen
        name="Alerts"
        component={NotificationsHistory}
        options={{
          title: 'Notifikace',
          tabBarIcon: ({ color }) => <Text style={{ fontSize: 22, color }}>🔔</Text>,
        }}
      />
      {supportAllowed ? (
        <Tabs.Screen
          name="Support"
          component={SupportList}
          options={{
            title: 'Podpora',
            tabBarBadge: supportUnread > 0 ? (supportUnread > 99 ? '99+' : supportUnread) : undefined,
            tabBarBadgeStyle: { backgroundColor: colors.accent, color: '#fff', fontSize: 11 },
            tabBarIcon: ({ color }) => <Text style={{ fontSize: 22, color }}>🎧</Text>,
          }}
        />
      ) : (
        <Tabs.Screen
          name="Me"
          component={Me}
          options={{
            title: 'Já',
            tabBarIcon: ({ color }) => <Text style={{ fontSize: 22, color }}>👤</Text>,
          }}
        />
      )}
    </Tabs.Navigator>
  );
}

export default function App() {
  // OTA check při startu
  useEffect(() => {
    checkForOtaUpdate();
    // Samsung/Android nechává aplikaci v paměti → „zavřít a otevřít" ji často nerestartuje.
    // Proto kontrola aktualizace i při každém návratu do popředí (max 1× za 10 min).
    let lastCheck = Date.now();
    const appStateSub = AppState.addEventListener('change', (st) => {
      if (st === 'active' && Date.now() - lastCheck > 10 * 60 * 1000) { lastCheck = Date.now(); checkForOtaUpdate(); }
    });
    return () => appStateSub.remove();
  }, []);

  // Push tap handler — registrujeme jednou při mountu App.
  useEffect(() => {
    // Studený start: app byl zabit, klik na notifikaci ho znovu otevírá.
    // Expo nabízí lastNotificationResponse jako "co bylo posledně tapnuté".
    Notifications.getLastNotificationResponseAsync().then((response) => {
      if (response?.notification?.request?.content?.data) {
        handleNotificationTap(response.notification.request.content.data);
      }
    });

    // Teplý start / běžící app: listener na nové tapy.
    const subscription = Notifications.addNotificationResponseReceivedListener(
      (response) => {
        const data = response?.notification?.request?.content?.data;
        if (data) handleNotificationTap(data);
      }
    );

    return () => subscription.remove();
  }, []);

  return (
    <SafeAreaProvider>
      <NavigationContainer ref={navigationRef} theme={navTheme}>
        <StatusBar style="light" />
        <Stack.Navigator
          initialRouteName="Gate"
          screenOptions={{ headerShown: false, animation: 'fade' }}
        >
          <Stack.Screen name="Gate" component={Gate} />
          <Stack.Screen name="Login" component={Login} />
          <Stack.Screen name="Tabs" component={TabsRoot} />
          <Stack.Screen
            name="TaskDetail"
            component={TaskDetail}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="ChatThread"
            component={ChatThread}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="NewChat"
            component={NewChat}
            options={{ animation: 'slide_from_bottom', presentation: 'modal' }}
          />
          <Stack.Screen
            name="EveningReflection"
            component={EveningReflection}
            options={{ animation: 'slide_from_bottom', presentation: 'modal' }}
          />
          <Stack.Screen
            name="Attendance"
            component={Attendance}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="NewGeoFence"
            component={NewGeoFence}
            options={{ animation: 'slide_from_bottom', presentation: 'modal' }}
          />
          <Stack.Screen
            name="PayRequest"
            component={PayRequest}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="SignContract"
            component={SignContract}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="MeProfile"
            component={Me}
            options={{
              animation: 'slide_from_right',
              headerShown: true,
              title: 'Můj účet',
              headerStyle: { backgroundColor: colors.surface },
              headerTintColor: colors.text,
              headerShadowVisible: false,
            }}
          />
          <Stack.Screen
            name="SupportThread"
            component={SupportThread}
            options={{ animation: 'slide_from_right' }}
          />
          <Stack.Screen
            name="LmSupport"
            component={SupportList}
            initialParams={{ lm: true }}
            options={{ animation: 'slide_from_right', headerShown: true, title: 'LM podpora', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="Ads"
            component={Ads}
            options={{ animation: 'slide_from_right', headerShown: true, title: 'Reklama', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="AdsLive"
            component={AdsLive}
            options={{ animation: 'slide_from_right', headerShown: true, title: 'Reklama živě', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="AdsPage"
            component={AdsPage}
            options={{ animation: 'slide_from_right', headerShown: true, title: 'Stránka', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="AdsWeb"
            component={AdsWeb}
            options={{ animation: 'slide_from_right', headerShown: true, title: 'Centrum reklamy', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="SalesWeb"
            component={SalesWeb}
            options={{ animation: 'slide_from_right', headerShown: true, title: 'Obchodník', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="VideoCall"
            component={VideoCall}
            options={{ animation: 'slide_from_bottom', headerShown: true, title: 'Videohovor', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="VideoCalls"
            component={VideoCalls}
            options={{ animation: 'slide_from_right', headerShown: true, title: 'Videohovory', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="SalesStats"
            component={SalesStats}
            options={{ animation: 'slide_from_right', headerShown: true, title: 'Výsledky obchodu', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="MilionarWeb"
            component={MilionarWeb}
            options={{ animation: 'slide_from_right', headerShown: true, title: 'Laundromats Milionář', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="GameAdminWeb"
            component={GameAdminWeb}
            options={{ animation: 'slide_from_right', headerShown: true, title: 'Správa hry', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="WebStatsWeb"
            component={WebStatsWeb}
            options={{ animation: 'slide_from_right', headerShown: true, title: 'Návštěvnost webu', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="WebInquiriesWeb"
            component={WebInquiriesWeb}
            options={{ animation: 'slide_from_right', headerShown: true, title: 'Poptávky z webu', headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="Meetings"
            component={Meetings}
            options={{
              animation: 'slide_from_right',
              headerShown: true,
              title: 'Schůzky',
              headerStyle: { backgroundColor: colors.surface },
              headerTintColor: colors.text,
              headerShadowVisible: false,
            }}
          />
          <Stack.Screen
            name="SupportSound"
            component={SupportSound}
            options={{
              animation: 'slide_from_right',
              headerShown: true,
              title: 'Zvuk notifikace',
              headerStyle: { backgroundColor: colors.surface },
              headerTintColor: colors.text,
              headerShadowVisible: false,
            }}
          />
          <Stack.Screen
            name="AssistantSettings"
            component={AssistantSettings}
            options={{ animation: 'slide_from_right' }}
          />
        </Stack.Navigator>
      </NavigationContainer>
    </SafeAreaProvider>
  );
}
