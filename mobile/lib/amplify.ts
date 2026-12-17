import 'react-native-get-random-values';
import 'react-native-url-polyfill/auto';
import { Amplify } from 'aws-amplify';
import { cognitoUserPoolsTokenProvider } from 'aws-amplify/auth/cognito';
import { fetchAuthSession } from 'aws-amplify/auth';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getOnDutyName } from './onDuty';

Amplify.configure({
  Auth: {
    Cognito: {
      userPoolId: process.env.EXPO_PUBLIC_COGNITO_USER_POOL_ID!,
      userPoolClientId: process.env.EXPO_PUBLIC_COGNITO_APP_CLIENT_ID!,
    },
  },
  API: {
    GraphQL: {
      endpoint: process.env.EXPO_PUBLIC_APPSYNC_URL!,
      region: process.env.EXPO_PUBLIC_AWS_REGION ?? 'us-east-1',
      defaultAuthMode: 'userPool',
    },
  },
}, {
  API: {
    GraphQL: {
      // Send the ID token (not the access token): resolvers read the user's
      // custom:buildingId / custom:residentId claims, which only the ID token carries.
      headers: async () => {
        const idToken = (await fetchAuthSession()).tokens?.idToken?.toString();
        const h: Record<string, string> = idToken ? { Authorization: idToken } : {};
        // Shared caseta phone: tell the backend which guard is acting.
        // URI-encoded so names with accents are valid header values.
        const staff = getOnDutyName();
        if (staff) h['x-staff-name'] = encodeURIComponent(staff);
        return h;
      },
    },
  },
});

// Persist tokens across app restarts (default is in-memory only)
cognitoUserPoolsTokenProvider.setKeyValueStorage(AsyncStorage);
