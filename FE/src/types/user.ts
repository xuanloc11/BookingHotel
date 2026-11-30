export interface UserProfile {
  pending_email?: string;
  id: number | string;
  email: string;
  full_name: string;
  phone?: string;
  role?: string;
  avatar_url?: string;
  date_joined?: string;
}

export interface UpdateUserProfileRequest {
  full_name?: string;
  phone?: string;
  email?: string;
}
