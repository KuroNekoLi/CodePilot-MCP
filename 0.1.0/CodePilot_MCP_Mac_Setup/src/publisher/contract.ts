export type ContentRef = {scope:"platform";ownerId:null;materialId:string;releaseId:string} |
  {scope:"private";ownerId:string;materialId:string;releaseId:string};
export type BbcFirebaseTarget={project:string;bucket:string;uid:string;firestoreBase?:string;storageBase?:string;storageApiBase?:string;storageUploadBase?:string};
