import { Observable } from "rxjs";
import { Board, DisplayUpdate } from "./board";
import { Util } from './util';

export class Piece {
  type: string;
  coords: string;
  selected: boolean;
  targeted: boolean;
  color: string;
  id: string;
  unMoved: boolean;

  constructor(coords: string, type: string) {
    this.type = type;
    this.coords = coords;
    this.selected = false;
    this.targeted = false;
    this.unMoved = true;

    var pType: string[] = Util.ParseType(type);
    this.color = pType.length > 1 ? pType[1] : "";
    this.id = Util.makeId(5);
  }

  canMove(stageId: string, board: Board, doNotOverwriteDetail: boolean) {
    return false;
  }

  move(coords: string, board: Board, displayUpdates: DisplayUpdate[], oldStageId: string, newStageId: string) {
    var obs: Observable<boolean> = new Observable<boolean>((_obs) => {
      this._move(
        coords,
        true,
        oldStageId,
        newStageId
      ).subscribe((success2) => {
        if (success2) {
          this.unMoved = false;
        }
        _obs.next(success2);
      });
    });
    return obs;
  }

  _move(coords: string, updSvr: boolean, oldStageId: string, newStageId: string): Observable<boolean> {
    var obs: Observable<boolean> = new Observable<boolean>((_obs) => {
      if (updSvr) {
        Util.wrMove(
          oldStageId,
          newStageId,
          coords,
          this.type,
          this.coords,
          "",
          0
        ).subscribe((success) => {
          if (success) {
            this.coords = coords;
            this.selected = false;
          }
          _obs.next(success);
        });
      } else {
        this.coords = coords;
        this.selected = false;
        _obs.next(true);
      }
    });
    return obs;
  }
}
