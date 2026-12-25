/**
 * Sign-in flow:
 *   login → (first login with the emailed temporary password) new-password
 *   login → forgot → reset (code sent by email + new password)
 *
 * Errors are shown inline next to the form, in Spanish, instead of alerts.
 */
import { useEffect, useRef, useState, type ComponentRef } from "react";
import {
  Dimensions,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { Feather } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, {
  Defs,
  LinearGradient,
  Rect,
  Stop,
} from "react-native-svg";
import {
  confirmResetPassword,
  confirmSignIn,
  resetPassword,
  signIn,
} from "aws-amplify/auth";
import {
  Button,
  FadeIn,
  Field,
  haptic,
  Title,
  useKeyboardHeight,
} from "../../components/ui";
import { colors, fontSize, radius, shadow, spacing } from "../../lib/theme";

type Step = "login" | "new-password" | "forgot" | "reset";

function friendlyError(err: unknown): string {
  const name = (err as { name?: string })?.name ?? "";
  const msg = (err as { message?: string })?.message ?? "";
  if (name === "NotAuthorizedException")
    return "Correo o contraseña incorrectos.";
  if (name === "UserNotFoundException")
    return "No encontramos una cuenta con ese correo.";
  if (name === "LimitExceededException" || name === "TooManyRequestsException")
    return "Demasiados intentos. Espera unos minutos e intenta de nuevo.";
  if (name === "CodeMismatchException")
    return "El código no es correcto. Revisa tu correo.";
  if (name === "ExpiredCodeException")
    return "El código venció. Solicita uno nuevo.";
  if (name === "InvalidPasswordException" || /password/i.test(msg))
    return "La contraseña debe tener al menos 8 caracteres, con mayúsculas, minúsculas y números.";
  if (name === "NetworkError" || /network/i.test(msg))
    return "Sin conexión. Revisa tu internet.";
  return "No pudimos completar la solicitud. Intenta de nuevo.";
}

export default function LoginScreen() {
  const insets = useSafeAreaInsets();
  const [step, setStep] = useState<Step>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [code, setCode] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const pwRef = useRef<ComponentRef<typeof TextInput>>(null);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const cardY = useRef(0);
  const kb = useKeyboardHeight();

  // When the keyboard opens, bring the form card to the top of the visible
  // area so every field and the submit button sit above the keyboard.
  useEffect(() => {
    if (kb > 0) {
      const t = setTimeout(
        () =>
          scrollRef.current?.scrollTo({
            y: Math.max(cardY.current - 12, 0),
            animated: true,
          }),
        50,
      );
      return () => clearTimeout(t);
    }
  }, [kb]);

  const go = (s: Step) => {
    setError("");
    setInfo("");
    setStep(s);
  };

  const run = async (fn: () => Promise<void>) => {
    setLoading(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      haptic("error");
      setError(friendlyError(e));
    } finally {
      setLoading(false);
    }
  };

  const handleLogin = () => {
    if (!email.trim() || !password) {
      setError("Escribe tu correo y tu contraseña.");
      return;
    }
    run(async () => {
      const res = await signIn({
        username: email.trim().toLowerCase(),
        password,
        // USER_PASSWORD_AUTH avoids the SRP flow, which can throw
        // "An unknown error has occurred" on React Native (crypto/BigInt).
        options: { authFlowType: "USER_PASSWORD_AUTH" },
      });
      if (
        res.nextStep.signInStep === "CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED"
      ) {
        setNewPassword("");
        go("new-password");
      }
      // On success the Hub listener in app/_layout.tsx redirects.
    });
  };

  const handleNewPassword = () =>
    run(async () => {
      await confirmSignIn({ challengeResponse: newPassword });
    });

  const handleForgot = () => {
    if (!email.trim()) {
      setError("Escribe el correo de tu cuenta.");
      return;
    }
    run(async () => {
      await resetPassword({ username: email.trim().toLowerCase() });
      setCode("");
      setNewPassword("");
      go("reset");
      setInfo("Te enviamos un código a tu correo.");
    });
  };

  const handleReset = () =>
    run(async () => {
      await confirmResetPassword({
        username: email.trim().toLowerCase(),
        confirmationCode: code.trim(),
        newPassword,
      });
      haptic("success");
      setPassword("");
      go("login");
      setInfo("Contraseña actualizada. Ya puedes iniciar sesión.");
    });

  const copy: Record<Step, { title: string; sub: string }> = {
    login: { title: "Bienvenido", sub: "Inicia sesión para continuar" },
    "new-password": {
      title: "Crea tu contraseña",
      sub: "Es tu primer inicio de sesión. Elige una contraseña nueva.",
    },
    forgot: {
      title: "Recupera tu acceso",
      sub: "Te enviaremos un código a tu correo.",
    },
    reset: {
      title: "Nueva contraseña",
      sub: "Escribe el código que recibiste y tu nueva contraseña.",
    },
  };

  const pwToggle = (
    <Pressable
      onPress={() => setShowPw((v) => !v)}
      hitSlop={10}
      accessibilityRole="button"
      accessibilityLabel={showPw ? "Ocultar contraseña" : "Mostrar contraseña"}
      style={styles.eye}
    >
      <Feather
        name={showPw ? "eye-off" : "eye"}
        size={18}
        color={colors.gray500}
      />
    </Pressable>
  );

  return (
    <View style={styles.root}>
      <StatusBar style="dark" />
      <Svg
        style={styles.bgSvg}
        width="100%"
        height={340}
        preserveAspectRatio="none"
        pointerEvents="none"
      >
        <Defs>
          <LinearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor="#C6DEF8" />
            <Stop offset="1" stopColor={colors.background} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#bg)" />
      </Svg>
      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        contentContainerStyle={[
          styles.scroll,
          {
            paddingTop: insets.top + 16,
            paddingBottom: (kb || insets.bottom) + spacing.lg,
          },
        ]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <FadeIn style={styles.brand}>
          <View style={styles.logoTile}>
            <Image
              source={require("../../assets/logo.png")}
              style={styles.logo}
              resizeMode="contain"
              accessibilityLabel="UrbantIA"
            />
          </View>
          {/* Only where it leaves the whole form on screen */}
          {Dimensions.get("window").height > 740 && step === "login" ? (
            <Image
              source={require("../../assets/edificio-dia.webp")}
              style={styles.building}
              resizeMode="contain"
              accessibilityElementsHidden
              importantForAccessibility="no"
            />
          ) : null}
        </FadeIn>

        <View onLayout={(e) => (cardY.current = e.nativeEvent.layout.y)}>
          <FadeIn index={1} style={styles.card}>
            {step !== "login" ? (
              <Pressable
                onPress={() => go("login")}
                style={styles.backRow}
                accessibilityRole="button"
                hitSlop={8}
              >
                <Feather name="arrow-left" size={18} color={colors.gray600} />
                <Text style={styles.backText}>Volver</Text>
              </Pressable>
            ) : null}
            <Title size="xl">{copy[step].title}</Title>
            <Text style={styles.sub}>{copy[step].sub}</Text>

            {info ? (
              <View
                style={[styles.banner, styles.bannerInfo]}
                accessibilityLiveRegion="polite"
              >
                <Feather name="check-circle" size={16} color={colors.success} />
                <Text style={[styles.bannerText, { color: "#0B6B36" }]}>
                  {info}
                </Text>
              </View>
            ) : null}
            {error ? (
              <View
                style={[styles.banner, styles.bannerError]}
                accessibilityLiveRegion="assertive"
              >
                <Feather name="alert-circle" size={16} color={colors.error} />
                <Text style={[styles.bannerText, { color: "#B42318" }]}>
                  {error}
                </Text>
              </View>
            ) : null}

            <View style={styles.fields}>
              {step === "login" || step === "forgot" ? (
                <Field
                  label="Correo electrónico"
                  icon="mail"
                  value={email}
                  onChangeText={setEmail}
                  placeholder="tu@correo.com"
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="email"
                  textContentType="username"
                  returnKeyType={step === "login" ? "next" : "send"}
                  onSubmitEditing={() =>
                    step === "login" ? pwRef.current?.focus() : handleForgot()
                  }
                />
              ) : null}

              {step === "login" ? (
                <Field
                  ref={pwRef}
                  right={pwToggle}
                  label="Contraseña"
                  icon="lock"
                  value={password}
                  onChangeText={setPassword}
                  placeholder="Tu contraseña"
                  secureTextEntry={!showPw}
                  autoComplete="password"
                  textContentType="password"
                  returnKeyType="go"
                  onSubmitEditing={handleLogin}
                />
              ) : null}

              {step === "reset" ? (
                <Field
                  label="Código de verificación"
                  icon="hash"
                  value={code}
                  onChangeText={setCode}
                  placeholder="123456"
                  keyboardType="number-pad"
                  autoComplete="one-time-code"
                  textContentType="oneTimeCode"
                  maxLength={8}
                />
              ) : null}

              {step === "new-password" || step === "reset" ? (
                <Field
                  right={pwToggle}
                  label="Nueva contraseña"
                  icon="lock"
                  value={newPassword}
                  onChangeText={setNewPassword}
                  placeholder="Mínimo 8 caracteres"
                  secureTextEntry={!showPw}
                  autoComplete="new-password"
                  textContentType="newPassword"
                  helper="Usa mayúsculas, minúsculas y números."
                  returnKeyType="done"
                  onSubmitEditing={
                    step === "reset" ? handleReset : handleNewPassword
                  }
                />
              ) : null}
            </View>

            {step === "login" ? (
              <>
                <Button
                  title="Iniciar sesión"
                  onPress={handleLogin}
                  loading={loading}
                  style={styles.cta}
                />
                <Pressable
                  onPress={() => go("forgot")}
                  style={styles.link}
                  accessibilityRole="button"
                  hitSlop={6}
                >
                  <Text style={styles.linkText}>¿Olvidaste tu contraseña?</Text>
                </Pressable>
              </>
            ) : step === "forgot" ? (
              <Button
                title="Enviar código"
                icon="send"
                onPress={handleForgot}
                loading={loading}
                style={styles.cta}
              />
            ) : step === "reset" ? (
              <Button
                title="Guardar contraseña"
                onPress={handleReset}
                loading={loading}
                disabled={!code.trim() || newPassword.length < 8}
                style={styles.cta}
              />
            ) : (
              <Button
                title="Guardar y entrar"
                onPress={handleNewPassword}
                loading={loading}
                disabled={newPassword.length < 8}
                style={styles.cta}
              />
            )}
          </FadeIn>
        </View>

        <Text style={styles.footer}>
          ¿No tienes acceso? Pide a la administración de tu edificio que te dé
          de alta.
        </Text>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  building: { width: 290, height: 214, marginTop: 6, marginBottom: -28 },
  bgSvg: { position: "absolute", top: 0, left: 0, right: 0 },
  scroll: {
    flexGrow: 1,
    paddingHorizontal: spacing.md,
    maxWidth: 480,
    width: "100%",
    alignSelf: "center",
  },
  brand: { alignItems: "center", marginBottom: spacing.lg },
  logoTile: {
    backgroundColor: colors.white,
    borderRadius: 18,
    paddingVertical: 10,
    paddingHorizontal: 16,
    ...shadow.raised,
  },
  logo: { width: 200, height: 58 },
  card: {
    backgroundColor: colors.white,
    borderRadius: radius.xl,
    padding: spacing.lg,
    ...shadow.raised,
  },
  backRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: spacing.md,
    minHeight: 32,
    alignSelf: "flex-start",
  },
  backText: { color: colors.gray600, fontWeight: "600", fontSize: fontSize.sm },
  sub: {
    fontSize: fontSize.sm,
    color: colors.textMuted,
    marginTop: 6,
    lineHeight: 19,
  },
  fields: { gap: spacing.md, marginTop: spacing.lg },
  eye: {
    width: 40,
    height: 44,
    marginRight: -8,
    alignItems: "center",
    justifyContent: "center",
  },
  banner: {
    flexDirection: "row",
    gap: 8,
    alignItems: "flex-start",
    borderRadius: radius.md,
    padding: 12,
    marginTop: spacing.md,
  },
  bannerError: { backgroundColor: colors.errorLight },
  bannerInfo: { backgroundColor: colors.successLight },
  bannerText: {
    flex: 1,
    fontSize: fontSize.sm,
    fontWeight: "600",
    lineHeight: 19,
  },
  cta: { marginTop: spacing.lg },
  link: {
    alignSelf: "center",
    marginTop: spacing.md,
    minHeight: 36,
    justifyContent: "center",
    paddingHorizontal: 8,
  },
  linkText: { color: colors.primary, fontWeight: "600", fontSize: fontSize.sm },
  footer: {
    textAlign: "center",
    color: colors.textMuted,
    fontSize: fontSize.xs,
    marginTop: spacing.lg,
    lineHeight: 17,
    paddingHorizontal: spacing.lg,
  },
});
