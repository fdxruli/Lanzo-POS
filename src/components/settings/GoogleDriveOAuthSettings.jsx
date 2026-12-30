import { GoogleOAuthProvider } from '@react-oauth/google';
import GoogleDriveSettings from './GoogleDriveSettings';

export default function GoogleDriveOAuthSettings(props) {
  return (
    <GoogleOAuthProvider clientId={import.meta.env.VITE_GOOGLE_CLIENT_ID?.trim() || ''}>
      <GoogleDriveSettings {...props} />
    </GoogleOAuthProvider>
  );
}
