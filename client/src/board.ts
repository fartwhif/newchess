import { Observable } from "rxjs";
import { Display } from "./display";
import { Matrix, ORIENTATION } from "./matrix";
import { Piece } from "./piece";
import { Bishop } from "./pieces/bishop";
import { Blank } from "./pieces/blank";
import { King } from "./pieces/king";
import { Knight } from "./pieces/knight";
import { Pawn } from "./pieces/pawn";
import { Queen } from "./pieces/queen";
import { Rook } from "./pieces/rook";
import { Util } from "./util";

export class DisplayUpdate {
  command: string = "";
  coords: string = "";
  arg1: boolean | string = "";
  constructor({ command = "", coords = "", arg1 = "" }) {
    this.command = command;
    this.coords = coords;
    this.arg1 = arg1;
  }
}
export class ResultOfMove {
  success: boolean = false;
  updates: DisplayUpdate[] = [];
  constructor({ success = false, updates = [] }) {
    this.success = success;
    this.updates = updates;
  }
}
export enum HIT_RESULT {
  NONE,
  SELECT,
  DESELECT,
  MOVE,
}
export class Board {
  state: Matrix = new Matrix();
  boardOrientation: ORIENTATION = ORIENTATION.TOP;
  selection: string | null = null;
  target: string | null = null;
  history: string[] = [];

  constructor() { }

  hasSelection = () => {
    return this.selection != null;
  };
  move = (coords: string, newStageId: string): Observable<ResultOfMove> => {
    var obs: Observable<ResultOfMove> = new Observable<ResultOfMove>((_obs) => {
      var displayUpdates: DisplayUpdate[] = [];
      var _selection: string = (this.selection == null) ? "" : this.selection;
      var piece: Piece = this.state.get(_selection);
      piece.move(
        coords,
        this,
        displayUpdates,
        this.history[this.history.length - 1],
        newStageId
      ).subscribe((success) => {
        if (success) {
          this.set(_selection, "blank");
          this.set(coords, null, piece);
          displayUpdates.push({ command: "setPiece", coords: _selection, arg1: "blank" });
          displayUpdates.push({ command: "setPiece", coords: coords, arg1: piece.type });
          displayUpdates.push({ command: "select", coords: _selection, arg1: false });
          this.selection = null;
          this.history.push(newStageId);
        }
        _obs.next({ success: success, updates: displayUpdates });
      });

    });
    return obs;
  };
  reorient = (newOrientation: ORIENTATION) => {
    if (newOrientation == this.boardOrientation) {
      return; //nothing to do
    }
    this.state = this.state.asOrientation(newOrientation);
  };
  canMove = (coords: string, stageId: string) => {
    // should this not use the provided coords instead?
    var piece = this.state.get(this.selection ?? "");
    var t = piece.canMove(stageId, this, false);
    return t;
  };
  select = (coords: string, selected: boolean) => {
    var piece = this.state.get(coords);
    if (selected) {
      piece.selected = true;
      this.selection = coords;
    } else {
      piece.selected = false;
      this.selection = null;
    }
  };
  target_ = (coords: string, targeted: boolean) => {
    let piece = this.state.get(coords);
    if (targeted) {
      piece.targeted = true;
      this.target = coords;
    } else {
      piece.targeted = false;
      this.target = null;
    }
  };
  interrupt = (display: Display | null) => {
    if (this.target != null) {
      this.target_(this.target, false);
    }
    if (this.selection != null) {
      if (display) {
        display.select(this.selection, false);
      }
      this.select(this.selection, false);
    }
  };
  hitTest = (coords: string): HIT_RESULT => {
    var retVal: HIT_RESULT = HIT_RESULT.NONE;
    if (this.hasSelection()) {
      var piece = this.state.get(this.selection ?? "");
      if (this.selection == coords) {
        retVal = HIT_RESULT.DESELECT;
      } else {
        retVal = HIT_RESULT.MOVE;
      }
    } else {
      var piece = this.state.get(coords);
      if (piece.type != "blank") {
        retVal = HIT_RESULT.SELECT;
      }
    }
    return retVal;
  };

  set = (coords: string, _type: string | null, piece: Piece | null = null) => {
    var nCoords = Util.CoordsToNumeric(coords);
    var x = nCoords[0];
    var y = nCoords[1];
    var type: string = _type == null ? "" : _type;

    if (piece == null) {
      var pType = Util.ParseType(type);
      var direction = pType[1] == "white" ? -1 : 1;
      piece = new Piece(coords, type);
      switch (pType[0]) {
        case "pawn":
          piece = new Pawn(coords, type);
          break;
        case "blank":
          piece = new Blank(coords, type);
          break;
        case "rook":
          piece = new Rook(coords, type);
          break;
        case "bishop":
          piece = new Bishop(coords, type);
          break;
        case "knight":
          piece = new Knight(coords, type);
          break;
        case "king":
          piece = new King(coords, type);
          break;
        case "queen":
          piece = new Queen(coords, type);
          break;
      }
    }
    this.state.set(x, y, piece);
  };
}
